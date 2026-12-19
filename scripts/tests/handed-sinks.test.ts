import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { HIDDEN } from "../src/core/redaction/redact.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { parseJsonLine } from "../src/core/disk/files.ts";
import { ok, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import {
  childStderr,
  MODES,
  NAME,
  read,
  TURNS,
  turnFile,
  twoTurns as twoTurnsOn,
  type Mode,
} from "./support/two-turns.ts";

// A handed value is in no sink, whatever shape a child gives it, on the turn of the client that
// handed it and on a later one from a client that did not (support/two-turns.ts). Each shape is
// witnessed by a turn-labelled diagnostic on both streams, tool input, answer, event and
// transcript item.

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

const twoTurns = (mode: Mode, value: string, prompt: string, second = prompt) =>
  twoTurnsOn(rig, mode, value, prompt, second);

const forms = (value: string): string[] => [
  ...new Set([value, JSON.stringify(value).slice(1, -1)]),
];

const found = (text: string, value: string): string[] =>
  forms(value).filter((form) => text.includes(form));

const SHAPES = [
  { shape: "text", value: "synthetic-plain-value-41c2", lands: "raw" },
  { shape: "text", value: "synthetic-first-line\nsynthetic-second-line", lands: "raw" },
  { shape: "number", value: "73019284615", lands: "raw" },
  { shape: "key", value: "synthetic-key-value-9c1", lands: "raw" },
  { shape: "escaped", value: "synthetic/escaped-välue", lands: "raw" },
  { shape: "text", value: "assistant", lands: "tag" },
] as const;

for (const mode of MODES) {
  for (const { shape, value } of SHAPES) {
    test(`${mode}: a handed value a child writes as ${shape} is masked where it lands and in no sink, on both turns (${JSON.stringify(value)})`, async () => {
      const prefix = `sample ${shape} ${NAME}`;
      const turned = await twoTurns(mode, value, `${prefix} t0001`, `${prefix} t0002`);

      expect(turned.statuses).toEqual(["success", "success"]);
      // 'assistant' itself is an SDK discriminant, not caller content.
      if (value !== "assistant") expect(found(turned.everything, value)).toEqual([]);
      for (const [index, turn] of TURNS.entries()) {
        const data = shape === "key" ? { [HIDDEN]: true } : HIDDEN;
        const input = { tag: turn, data };
        const response = `${turn} answer: ${HIDDEN}`;
        const raw = turnFile(turned, turn, "raw.ndjson");
        // A value standing as a JSON number reaches past any string's content: the whole frame
        // becomes the safe record, and no tool call is read from it.
        const frame = shape === "number" ? "[null]" : JSON.stringify({ type: "sample", ...input });
        for (const stream of [raw, ...(mode === "rpc" ? [turned.spills[index] ?? ""] : [])]) {
          expect(stream).toContain(`${turn} stdout: ${HIDDEN}\n`);
          expect(stream).toContain(frame);
          expect(found(stream, value)).toEqual([]);
        }
        expect(childStderr(turned, mode, turn)).toContain(`${turn} stderr: ${HIDDEN}\n`);
        expect(turned.results[index]).toMatchObject({ turn_id: turn, response });
        expect(turned.events).toContainEqual(
          expect.objectContaining({ turn_id: turn, kind: "assistant", text: response }),
        );
        const content = JSON.stringify(input);
        if (shape !== "number")
          expect(turned.events).toContainEqual(
            expect.objectContaining({ turn_id: turn, kind: "tool", content }),
          );
        for (const item of [
          { role: "assistant", content: response },
          ...(shape === "number" ? [] : [{ role: "tool", content }]),
          { role: "user", content: `${prefix} ${turn}` },
        ]) {
          expect(turned.page.items).toContainEqual(
            expect.objectContaining({ turn_id: turn, ...item }),
          );
        }
      }
      expect(turned.page.turn).toMatchObject({
        turn_id: "t0002",
        response: `t0002 answer: ${HIDDEN}`,
      });
    }, 60_000);
  }

  test(`${mode}: a session named after a handed value fails its turn by name and is never stored or resumed`, async () => {
    const value = crypto.randomUUID();

    const turned = await twoTurns(mode, value, `session-env ${NAME}`, "after");
    const launches = rig.fake().filter((line) => line.kind === "launch");
    expect(launches).toHaveLength(2);
    const argv = launches.flatMap((line) => line.argv);
    const resumed = launches[1]?.argv ?? [];
    expect(resumed).toContain("--resume");
    const first = turnFile(turned, "t0001", "raw.ndjson")
      .split("\n")
      .map(parseJsonLine)
      .find((frame) => frame?.["type"] === "session")?.["id"];
    if (typeof first !== "string" || first === HIDDEN)
      throw new Error("missing safe opening session");
    expect(resumed[resumed.indexOf("--resume") + 1]).toBe(first);
    expect(turned.page.thread.session_id).toBe(first);
    expect(JSON.parse(read(join(turned.dir, "session.json")))).toMatchObject({ id: first });
    const alias = join(turned.dir, "..", "..", "lineage", `${first}.json`);
    expect(JSON.parse(read(alias))).toMatchObject({
      node: expect.stringContaining(turned.page.thread.thread),
    });

    expect(turned.statuses).toEqual(["error", "success"]);
    expect(turnFile(turned, "t0001", "result.json")).toContain(NAME);
    expect(read(join(turned.dir, "session.json"))).not.toContain(HIDDEN);
    expect(found(turned.everything, value)).toEqual([]);
    expect(argv.filter((arg) => arg.includes(value) || arg.includes(HIDDEN))).toEqual([]);
  }, 60_000);
}

test("a handed value of fewer than eight characters is refused by name before anything is posted", async () => {
  const plain = connect({ env: testEnv(rig), home: rig.base });
  const { thread } = ok(await plain.thread_create({ harness: "echo" })).thread;
  const dir = threadPath(plain.settings.stateDir, ThreadId(thread));

  for (const value of ["482913", "🔑🔑🔑🔑"]) {
    const short = connect({ env: { ...testEnv(rig), [NAME]: value }, home: rig.base });
    const created = await short.thread_create({ harness: "echo", prompt: "hello" });
    const sent = await short.thread_send({ thread, message: "hello" });

    for (const refused of [created, sent]) {
      expect(refused).toMatchObject({
        kind: "error",
        error: { details: { reason: "env_value_too_short", names: [NAME] } },
      });
    }
  }
  const listed = ok(await plain.thread_list({ all_scope: true })).threads;
  expect(listed.map((row) => row.thread)).toEqual([thread]);
  expect(existsSync(join(dir, "turns", "t0001"))).toBe(false);
});
