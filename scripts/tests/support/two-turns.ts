import { expect } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { connect, type Harness } from "../../sdk.ts";
import { waitForFile } from "../../src/core/files.ts";
import { ThreadId, TurnId } from "../../src/core/ids.ts";
import { threadPath } from "../../src/core/store.ts";
import { readResult } from "../../src/core/turns.ts";
import { eventReader } from "../../src/core/transcript.ts";
import { ok, quiet, testEnv, WAIT_MS } from "./client.ts";
import type { Rig } from "./rig.ts";

// One handing client and one plain client run two turns of a thread on the same runner, with a
// print harness (one child per turn) or an rpc one (one child for both turns, its lines copied
// into each turn), and everything kept is collected: every file of the thread, the lineage names
// and the read answer. RPC spills are read while the child is held at its finish query.

export const NAME = "HARNESS_TEST_COLOR";
export const MODES = ["print", "rpc"] as const;
export type Mode = (typeof MODES)[number];
export const TURNS = [TurnId("t0001"), TurnId("t0002")];

const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });

export const read = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");

export type Turned = {
  readonly dir: string;
  readonly answer: string;
  readonly everything: string;
  readonly statuses: string[];
};

// The handing client creates with `prompt`; once its turn is held, a client that hands nothing
// sends `second` to the same runner; both turns run, and everything kept is collected.
export const twoTurns = async (
  rig: Rig,
  mode: Mode,
  value: string,
  prompt: string,
  second = prompt,
) => {
  const drivers = testEnv(rig)["OMO_HARNESS_DRIVERS"] ?? "";
  const echo = JSON.stringify(join(import.meta.dir, "echo-driver.ts"));
  writeFileSync(join(drivers, "echo-rpc.ts"), `export { driverRpc as driver } from ${echo};\n`);
  const harness = mode === "print" ? "echo" : "echo-rpc";
  rig.hold();
  const handed = connect({ env: { ...testEnv(rig), [NAME]: value }, home: rig.base });
  const plain: Harness = connect({ env: testEnv(rig), home: rig.base });
  const { thread } = ok(await handed.thread_create({ harness, prompt })).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  ok(await plain.thread_send({ thread, message: second }));
  const dir = threadPath(plain.settings.stateDir, ThreadId(thread));
  rig.release();
  const spills: string[] = [];
  if (mode === "rpc" && prompt.startsWith("sample ")) {
    for (const turn of TURNS) {
      const gate = join(rig.base, `go.${turn}`);
      try {
        expect(await waitForFile(`${gate}.reply-held`, WAIT_MS)).toBe(true);
        const files = readdirSync(join(dir, "rpc")).filter((file) => file.endsWith(".ndjson"));
        expect(files).toHaveLength(1);
        spills.push(read(join(dir, "rpc", files[0] ?? "")));
      } finally {
        writeFileSync(gate, "");
      }
    }
  }
  await quiet(plain, thread);
  const page = ok(await plain.thread_read({ thread }));
  const answer = JSON.stringify(page);
  const { stateDir } = plain.settings;
  const lineage = join(stateDir, "lineage");
  const files = filesUnder(dir).map((path) => `${relative(dir, path)}\n${read(path)}`);
  const names = existsSync(lineage) ? readdirSync(lineage) : [];
  const results = await Promise.all(TURNS.map((turn) => readResult(dir, turn)));
  return {
    dir,
    answer,
    everything: [...files, ...names, answer].join("\n"),
    statuses: results.map((result) => result?.status ?? "missing"),
    spills,
    page,
    results,
    events: await eventReader(dir)(),
  };
};

export const turnFile = (turned: Turned, turn: string, file: string): string =>
  read(join(turned.dir, "turns", turn, file));

export const childStderr = (turned: Turned, mode: Mode, turn: string): string =>
  mode === "print"
    ? turnFile(turned, turn, "stderr.log")
    : readdirSync(join(turned.dir, "rpc"))
        .filter((name) => name.endsWith(".stderr.log"))
        .map((name) => read(join(turned.dir, "rpc", name)))
        .join("");

export const everyFile = (dir: string): string =>
  existsSync(dir)
    ? filesUnder(dir)
        .map((path) => `${relative(dir, path)}\n${read(path)}`)
        .join("\n")
    : "";

// The ways a reader can get a value back out of stored text: as written, JSON-escaped, or by
// JSON-decoding any quoted run on a line, whatever escapes its writer chose (\uXXXX in either
// case, \/, \u0026). Independent of how the SDK masks.
export const recoverable = (text: string, value: string): boolean => {
  if (text.includes(value) || text.includes(JSON.stringify(value).slice(1, -1))) return true;
  for (const line of text.split("\n")) {
    for (let start = line.indexOf('"'); start !== -1; start = line.indexOf('"', start + 1)) {
      for (let end = line.indexOf('"', start + 1); end !== -1; end = line.indexOf('"', end + 1)) {
        try {
          const decoded: unknown = JSON.parse(line.slice(start, end + 1));
          if (typeof decoded === "string" && recoverable(decoded, value)) return true;
          break;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
    }
  }
  return false;
};
