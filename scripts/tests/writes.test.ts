import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { localNodes } from "../src/core/fleet/fleet.ts";
import { decodeLocal } from "../src/device/fleet-decode.ts";
import { asText, isRecord } from "../src/core/disk/files.ts";
import { watchPaths } from "../src/core/disk/tail.ts";
import { holders } from "../src/core/process/writer-ledger.ts";
import { writesScope } from "../src/core/create/writes.ts";
import { PAUSE_DIR } from "./support/pause-gate.ts";
import { clientFor, ok, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";
import { BUN } from "./support/cli-run.ts";
import { readUntil } from "./support/stream.ts";

const AT_GO = join(import.meta.dir, "support", "create-at-go.ts");
const PAUSED = join(import.meta.dir, "support", "paused-driver.ts");

// Resolves once `holds` is true, looking again whenever one of `paths` changes.
const until = async (holds: () => boolean, paths: readonly string[]): Promise<void> => {
  for (;;) {
    const changes = watchPaths(paths);
    try {
      if (holds()) return;
      await changes.next();
    } finally {
      changes.close();
    }
  }
};

const codeOf = (line: string): string => {
  const answer: unknown = JSON.parse(line);
  if (!isRecord(answer)) return "not an answer";
  const error = answer["error"];
  return isRecord(error) ? (asText(error["code"]) ?? "no code") : (asText(answer["kind"]) ?? "");
};

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

const PR = "owner/repo#12";

test("a second create naming a held resource is refused until the holder closes", async () => {
  const holder = ok(await client.thread_create({ harness: "echo", writes: [PR, "feat/x"] }));

  const refused = await client.thread_create({ harness: "echo", writes: ["./feat/x/", "a.ts"] });

  expect(refused).toMatchObject({
    kind: "error",
    error: {
      code: "writes_held",
      next_action: expect.stringContaining("thread_close"),
      details: {
        held: ["feat/x"],
        holder: holder.thread.thread,
        holders: [{ thread: holder.thread.thread, name: holder.thread.name, held: ["feat/x"] }],
      },
    },
  });
  ok(await client.thread_close({ thread: holder.thread.thread }));
  const next = ok(await client.thread_create({ harness: "echo", writes: ["feat/x"] }));
  expect(next.thread.thread).not.toBe(holder.thread.thread);
});

test("creates without shared resources are all admitted", async () => {
  ok(await client.thread_create({ harness: "echo", writes: ["a.ts"] }));
  ok(await client.thread_create({ harness: "echo", writes: ["b.ts"] }));
  ok(await client.thread_create({ harness: "echo" }));
});

test("of concurrent creates naming one resource exactly one wins", async () => {
  const answers = await Promise.all(
    Array.from({ length: 4 }, () => client.thread_create({ harness: "echo", writes: [PR] })),
  );

  expect(answers.filter((answer) => answer.kind === "ok")).toHaveLength(1);
  expect(answers.flatMap((answer) => (answer.kind === "error" ? [answer.error.code] : []))).toEqual(
    ["writes_held", "writes_held", "writes_held"],
  );
});

test("of separate processes paused together in the writes window, exactly one is admitted", async () => {
  const state = join(rig.base, "state");
  const paused = join(rig.base, "paused");
  mkdirSync(paused);
  const base = testEnv(rig);
  const env = { ...base, [PAUSE_DIR]: paused };
  const drivers = base["FAP_DRIVERS_PATH"] ?? "";
  writeFileSync(join(drivers, "paused.ts"), `export { driver } from ${JSON.stringify(PAUSED)};\n`);
  const children = Array.from({ length: 4 }, () =>
    Bun.spawn([BUN, AT_GO, "paused", PR], {
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    }),
  );
  const lineOf = (child: (typeof children)[number]) =>
    readUntil(child.stdout, (text) => text.endsWith("\n"));
  // Every process is connected and blocked on its stdin before any of them is told to go.
  expect(await Promise.all(children.map(lineOf))).toEqual([
    "ready\n",
    "ready\n",
    "ready\n",
    "ready\n",
  ]);
  for (const child of children) await child.stdin.write("go\n");
  // Each create pauses after its writes check until released. Without the admission all four
  // pass the check and sit in the window together; with it, the first holds the writes scope
  // and the others wait before their check. Either state is final until the release.
  await until(
    () => readdirSync(paused).length === 4 || holders(writesScope(state)).length > 0,
    [paused, state],
  );
  for (const child of children) {
    await child.stdin.write("release\n");
    await child.stdin.end();
  }
  const codes = await Promise.all(children.map(async (child) => codeOf(await lineOf(child))));
  expect(await Promise.all(children.map((child) => child.exited))).toEqual([0, 0, 0, 0]);

  expect(codes.toSorted()).toEqual(["ok", "writes_held", "writes_held", "writes_held"]);
});

test("writes are kept in thread.json and shown in local and decoded fleet rows", async () => {
  const created = ok(await client.thread_create({ harness: "echo", writes: [" a.ts ", PR, PR] }));
  const dir = join(rig.base, "state", "threads", created.thread.thread);

  expect(JSON.parse(readFileSync(join(dir, "thread.json"), "utf8")).writes).toEqual(["a.ts", PR]);
  const [row] = await localNodes(client.settings);
  expect(row?.writes).toEqual(["a.ts", PR]);
  const decoded = decodeLocal("far-box", { machine: "far-box", as_of: "", nodes: [row ?? {}] });
  expect(decoded.nodes[0]?.writes).toEqual(["a.ts", PR]);
});

test("an empty resource is refused", async () => {
  expect(await client.thread_create({ harness: "echo", writes: ["a.ts", " / "] })).toMatchObject({
    kind: "error",
    error: { code: "invalid_arguments" },
  });
});

test("a create through thread tools refuses writes before asking them", async () => {
  const asked: Record<string, unknown>[] = [];
  const tools = connect({ env: testEnv(rig), home: rig.base, tools: toolsWith(asked) });

  const refused = await tools.thread_create({ harness: "omo", name: "x", writes: [PR] });

  expect(refused).toMatchObject({
    kind: "error",
    error: { code: "unsupported", details: { reason: "writes_unsupported" } },
  });
  expect(asked).toEqual([]);
});
