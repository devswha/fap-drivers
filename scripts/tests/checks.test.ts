import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckExec, CheckExit, CheckRun } from "../src/core/checks/check-exec.ts";
import { outputHash } from "../src/core/checks/check-hash.ts";
import type { CheckSpec } from "../src/core/checks/check-spec.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { readResult, readTurns } from "../src/core/thread-store/turns.ts";
import { turnView } from "../src/core/views/views.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { virtualClock } from "./support/virtual-clock.ts";

// The runner runs a thread's checks once each turn ended and writes a receipt per check into the
// turn's result; an unchanged check is answered from its last receipt, and a check that times out
// or cannot start is a failing receipt beside a turn that keeps its own status.

const T1 = TurnId("t0001");
const T2 = TurnId("t0002");
const START = "2026-11-28T00:00:00.000Z";
const HASH = /^[0-9a-f]{64}$/;

let rig: Rig;
let work: string;

beforeEach(() => {
  rig = makeRig();
  work = join(rig.base, "work");
  mkdirSync(work);
  writeFileSync(join(work, "src.txt"), "one");
});

afterEach(() => {
  rig.dispose();
});

const exited = (exit_code: number, stdout = ""): CheckExit => ({ exit_code, stdout, stderr: "" });

// An executor that answers each run as `answer` says and keeps every run it was handed.
const fakeExec = (answer: (run: CheckRun) => Promise<CheckExit> = async () => exited(0, "ok")) => {
  const runs: CheckRun[] = [];
  const exec: CheckExec = (run) => {
    runs.push(run);
    return answer(run);
  };
  return { exec, runs };
};

const threadWith = async (checks: readonly CheckSpec[]): Promise<string> => {
  const dir = await rig.thread({ mode: "print" });
  const path = join(dir, "thread.json");
  const record: unknown = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...Object(record), checks }));
  return dir;
};

const unit = (): CheckSpec => ({ id: "unit", command: "bun test", cwd: work, inputs: ["src.txt"] });

const turn = async (dir: string, exec: CheckExec, message = "go"): Promise<void> => {
  await rig.queue(dir, message);
  await runThread(dir, { checks: { exec, clock: virtualClock().clock } });
};

const checksOf = async (dir: string, id: TurnId) => (await readResult(dir, id))?.checks;

test("the runner writes a receipt per check into the result of the turn that ended", async () => {
  const dir = await threadWith([unit(), { id: "lint", command: "false", cwd: work }]);
  const fake = fakeExec(async (run) => (run.command === "false" ? exited(1) : exited(0, "ok")));

  await turn(dir, fake.exec);

  expect(fake.runs.map((run) => [run.command, run.cwd])).toEqual([
    ["bun test", work],
    ["false", work],
  ]);
  const result = await readResult(dir, T1);
  expect(result?.status).toBe("success");
  expect(result?.checks).toEqual([
    {
      id: "unit",
      exit_code: 0,
      input_hash: expect.stringMatching(HASH),
      output_hash: outputHash("ok", ""),
      artifact_hash: expect.stringMatching(HASH),
      reused: false,
      ran_at: START,
    },
    expect.objectContaining({ id: "lint", exit_code: 1, reused: false }),
  ]);
  const [state] = (await readTurns(dir)).states;
  expect(state === undefined ? undefined : turnView(dir, state).checks).toEqual(result?.checks);
});

test("a check whose definition and inputs are unchanged is answered from its last receipt", async () => {
  const dir = await threadWith([unit()]);
  const fake = fakeExec();

  await turn(dir, fake.exec, "a");
  await turn(dir, fake.exec, "b");

  expect(fake.runs).toHaveLength(1);
  const first = (await checksOf(dir, T1))?.[0];
  expect(first?.reused).toBe(false);
  expect(await checksOf(dir, T2)).toEqual(first === undefined ? [] : [{ ...first, reused: true }]);
});

test("an input file changed without a commit, or by one, runs the check again", async () => {
  const git = (...args: string[]) =>
    Bun.$`git -c user.email=t@example.com -c user.name=t ${args}`.cwd(work).quiet();
  await git("init", "-q");
  await git("add", "src.txt");
  await git("commit", "-qm", "one");
  const dir = await threadWith([unit()]);
  const fake = fakeExec();

  await turn(dir, fake.exec, "a");
  writeFileSync(join(work, "src.txt"), "two");
  await turn(dir, fake.exec, "b");
  await git("commit", "-qam", "two");
  writeFileSync(join(work, "src.txt"), "three");
  await git("commit", "-qam", "three");
  await turn(dir, fake.exec, "c");

  expect(fake.runs).toHaveLength(3);
  const hashes = await Promise.all(
    [T1, T2, TurnId("t0003")].map(async (id) => (await checksOf(dir, id))?.[0]?.input_hash),
  );
  expect(new Set(hashes).size).toBe(3);
  expect((await checksOf(dir, T2))?.[0]?.reused).toBe(false);
});

test("a changed check definition or a changed artifact runs the check again", async () => {
  const withArtifact = { ...unit(), artifacts: ["out.txt"] };
  const dir = await threadWith([withArtifact]);
  const fake = fakeExec(async () => {
    writeFileSync(join(work, "out.txt"), "built");
    return exited(0, "ok");
  });

  await turn(dir, fake.exec, "a");
  writeFileSync(join(work, "out.txt"), "tampered");
  await turn(dir, fake.exec, "b");
  const path = join(dir, "thread.json");
  const record: unknown = JSON.parse(readFileSync(path, "utf8"));
  const changed = { ...withArtifact, command: "bun test --bail" };
  writeFileSync(path, JSON.stringify({ ...Object(record), checks: [changed] }));
  await turn(dir, fake.exec, "c");

  expect(fake.runs.map((run) => run.command)).toEqual(["bun test", "bun test", "bun test --bail"]);
});

test("a check past its timeout is ended and recorded failing, and the turn keeps its status", async () => {
  const dir = await threadWith([{ ...unit(), timeout_ms: 5_000 }]);
  const time = virtualClock();
  const fake = fakeExec(
    (run) =>
      new Promise((resolve) => {
        run.signal.addEventListener("abort", () => resolve(exited(137)), { once: true });
      }),
  );
  await rig.queue(dir, "go");

  const running = runThread(dir, { checks: { exec: fake.exec, clock: time.clock } });
  await time.advance(5_000);
  await running;

  expect(fake.runs[0]?.signal.aborted).toBe(true);
  const result = await readResult(dir, T1);
  expect(result?.status).toBe("success");
  expect(result?.checks).toEqual([
    expect.objectContaining({
      id: "unit",
      exit_code: 124,
      error: expect.stringMatching(/^timed_out: /),
      reused: false,
    }),
  ]);
});

test("a check that cannot start is recorded failing and is never reused", async () => {
  const dir = await threadWith([unit()]);
  const fake = fakeExec(() => Promise.reject(new Error("spawn /bin/sh ENOENT")));

  await turn(dir, fake.exec, "a");
  await turn(dir, fake.exec, "b");

  expect(fake.runs).toHaveLength(2);
  expect(await checksOf(dir, T2)).toEqual([
    expect.objectContaining({
      exit_code: 127,
      error: "not_started: spawn /bin/sh ENOENT",
      reused: false,
    }),
  ]);
  expect((await readResult(dir, T2))?.status).toBe("success");
});

test("the shipped executor records a real exit code and output, and a missing cwd as unstartable", async () => {
  const dir = await threadWith([
    { id: "real", command: "echo hi; exit 3", cwd: work },
    { id: "nowhere", command: "true", cwd: join(work, "missing") },
  ]);
  await rig.queue(dir, "go");

  await runThread(dir);

  expect(await checksOf(dir, T1)).toEqual([
    expect.objectContaining({ id: "real", exit_code: 3, output_hash: outputHash("hi\n", "") }),
    expect.objectContaining({
      id: "nowhere",
      exit_code: 127,
      error: expect.stringMatching(/^not_started: /),
    }),
  ]);
});
