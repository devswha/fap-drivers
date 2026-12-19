import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { driverFolder } from "../conformance.ts";
import { connect } from "../sdk.ts";
import { now, writeJson } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { lockPath } from "../src/core/process/lock.ts";
import { HIDDEN } from "../src/core/redaction/redact.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { claimTurn, readResult, turnFiles } from "../src/core/thread-store/turns.ts";
import { ok, quiet, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// What names a session, or is stored as a thread's own settings, never holds a handed value: a
// fork whose copy is named after one is refused by name before its ref is kept, a create whose
// own arguments hold one is refused before anything is made, and a ref read back from masked
// output (the marker) is neither stored nor handed to the next child.

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

const NAME = "HARNESS_TEST_COLOR";
const VALUE = "synthetic-handed-value-7f3a";
const ECHO_T = join(import.meta.dir, "support", "echo-surfaces.ts");

const filesUnder = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });

const stored = (state: string): string =>
  filesUnder(state)
    .map((path) => `${path}\n${readFileSync(path, "utf8")}`)
    .join("\n");

test("a fork whose copy is named after a handed value is refused by name and keeps no ref", async () => {
  const env = {
    ...testEnv(rig),
    FAP_DRIVERS_PATH: driverFolder(ECHO_T, "driver", join(rig.base, "t-drivers")),
  };
  const plain = connect({ env, home: rig.base });
  const source = ok(await plain.thread_create({ harness: "echo-t", prompt: "hello" }));
  await quiet(plain, source.thread.thread);
  rig.set("FAKE_ECHO_FORK_NAME", NAME);
  const handed = connect({
    env: { ...env, FAKE_ECHO_FORK_NAME: NAME, [NAME]: VALUE },
    home: rig.base,
  });

  const forked = await handed.thread_create({ harness: "echo-t", fork_from: source.thread.thread });

  expect(forked).toMatchObject({
    kind: "error",
    error: { details: { reason: "env_in_session", names: [NAME] } },
  });
  expect(stored(plain.settings.stateDir)).not.toContain(VALUE);
});

test("a protected fork source is refused before the fork hook receives its argv", async () => {
  const env = {
    ...testEnv(rig),
    FAP_DRIVERS_PATH: driverFolder(ECHO_T, "driver", join(rig.base, "t-drivers")),
  };
  const plain = connect({ env, home: rig.base });
  const { thread } = ok(await plain.thread_create({ harness: "echo-t", prompt: "hello" })).thread;
  await quiet(plain, thread);
  const source = ok(await plain.thread_read({ thread })).thread.session_id;
  if (source === undefined) throw new Error("missing live source session");
  const fork = connect({ env: { ...env, [NAME]: source }, home: rig.base });
  const answer = await fork.thread_create({ harness: "echo-t", fork_from: thread });
  expect(answer).toMatchObject({ kind: "error", error: { details: { names: [NAME] } } });
  expect(readFileSync(join(rig.base, "fake.ndjson"), "utf8")).not.toContain('"kind":"fork"');
});

test("a create whose own arguments hold a handed value is refused by name and makes nothing", async () => {
  const handed = connect({ env: { ...testEnv(rig), [NAME]: VALUE }, home: rig.base });

  const created = await handed.thread_create({ harness: "echo", extra_args: ["--key", VALUE] });
  const listed = ok(await handed.thread_list({ all_scope: true })).threads;

  expect(created).toMatchObject({
    kind: "error",
    error: { details: { reason: "env_in_arguments", names: [NAME] } },
  });
  expect(listed).toEqual([]);
  const state = handed.settings.stateDir;
  expect(existsSync(state) ? stored(state) : "").not.toContain(VALUE);
});

test("a session ref recovered from masked output is neither stored nor handed to the next child", async () => {
  const dir = await rig.thread({ mode: "print" });
  const T1 = TurnId("t0001");
  await rig.queue(dir, "a");
  await rig.queue(dir, "b");
  await claimTurn(dir, T1);
  const frames = [
    JSON.stringify({ type: "session", id: HIDDEN }),
    '{"type":"text","text":"echo: a"}',
    '{"type":"done"}',
  ];
  writeFileSync(turnFiles(dir, T1).raw, `${frames.join("\n")}\n`);
  await writeJson(lockPath(dir, 1), { at: now(), released_at: now(), turn_id: T1 });

  await runThread(dir);
  const argv = rig.fake().flatMap((line) => (line.kind === "launch" ? line.argv : []));

  expect(await readResult(dir, T1)).toMatchObject({ status: "error" });
  expect((await readResult(dir, TurnId("t0002")))?.status).toBe("success");
  expect(
    existsSync(join(dir, "session.json")) ? readFileSync(join(dir, "session.json"), "utf8") : "",
  ).not.toContain(HIDDEN);
  expect(argv.filter((arg) => arg.includes(HIDDEN))).toEqual([]);
});
