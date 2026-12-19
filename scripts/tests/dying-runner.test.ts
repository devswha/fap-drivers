import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { until } from "../src/conformance/waits.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { isLive, readLock } from "../src/core/process/lock.ts";
import { readTurns, turnFiles } from "../src/core/thread-store/turns.ts";
import { clientFor, ok, quietAllWith, testEnv, WAIT_MS, waitForHeld } from "./support/client.ts";
import { noProcfs } from "./support/ps-gate.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { endProcess, seenToExit } from "./support/rig-runners.ts";
import { safeSignal } from "./support/safe-signal.ts";

// A runner that dies does not answer for what was queued to it. Whoever waits on the thread next
// finds that work with no live holder and starts a runner, and a send never waits on a holder.

const T2 = TurnId("t0002");

let rig: Rig;
let client: Harness;
let stopped: number | undefined;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
  stopped = undefined;
});

afterEach(async () => {
  try {
    if (stopped !== undefined) expect(endProcess(stopped)).toBe(true);
    rig.release();
    await quietAllWith(client, AbortSignal.timeout(WAIT_MS));
  } finally {
    try {
      rig.dispose();
    } finally {
      rig.restoreEnv();
    }
  }
});

// The runner holding the first turn is stopped, so it runs nothing more, as a runner killed and
// not yet gone; the second turn is queued to it, and then it dies.
const queuedToTheDead = async (mode: "print" | "rpc"): Promise<string> => {
  rig.hold();
  const dir = await rig.thread({ mode });
  const thread = basename(dir);
  ok(await client.thread_send({ thread, message: "first" }));
  expect(await waitForHeld(rig.held, turnFiles(dir, TurnId("t0001")).result, 45_000)).toBe(true);
  const runner = (await readLock(dir))?.pid;
  if (runner === undefined) throw new Error("the held turn has no runner");
  safeSignal(runner, "SIGSTOP");
  stopped = runner;
  return thread;
};

const die = async (): Promise<void> => {
  if (stopped === undefined) return;
  expect(endProcess(stopped)).toBe(true);
  stopped = undefined;
  rig.release();
};

test("a turn queued to a runner that then dies runs once someone reads the thread", async () => {
  const thread = await queuedToTheDead("print");
  ok(await client.thread_send({ thread, message: "second" }));
  await die();

  const read = ok(await client.thread_read({ thread, wait_ms: 45_000 }));

  expect(read.turn).toMatchObject({ turn_id: T2, status: "success" });
}, 60_000);

test("a turn queued to a runner that then dies runs once someone follows the thread", async () => {
  const thread = await queuedToTheDead("print");
  ok(await client.thread_send({ thread, message: "second" }));
  await die();

  const ended: unknown[] = [];
  for await (const event of client.events({ thread, until_idle: true, from_turn: T2 })) {
    if (event.kind === "turn_ended") ended.push(event);
  }

  expect(ended).toEqual([expect.objectContaining({ turn_id: T2, status: "success" })]);
}, 60_000);

// The runner is this test's again: resumed, its hold released, and gone with its child.
const resume = async (): Promise<void> => {
  const runner = stopped;
  stopped = undefined;
  if (runner === undefined) throw new Error("no runner to resume");
  safeSignal(runner, "SIGCONT");
  rig.release();
  expect(seenToExit(runner)).toBe(true);
};

// Where the deadline falls is steer-deadline.test.ts's, on a clock it controls; here the real
// processes say only what was answered.
test("a steer no runner settles answers pending", async () => {
  const thread = await queuedToTheDead("rpc");

  const answer = ok(await client.thread_send({ thread, message: "turn left", delivery: "steer" }));

  expect(answer).toMatchObject({ delivery: "steer", status: "pending" });
  await resume();
}, 60_000);

// The answer may come before or after the resumed runner settles the steer (the deadline itself
// is steer-deadline.test.ts's, on a clock it moves); what the runner settled is its receipt.
test("a steer a resumed runner settles has a receipt naming its turn, and the runner exits", async () => {
  const thread = await queuedToTheDead("rpc");
  const sending = client.thread_send({ thread, message: "turn right", delivery: "steer" });
  const dir = join(rig.base, "state", "threads", thread);
  expect(await waitForFile(turnFiles(dir, T2).steer, WAIT_MS)).toBe(true);
  const runner = stopped;
  stopped = undefined;
  if (runner === undefined) throw new Error("no runner to resume");
  safeSignal(runner, "SIGCONT");

  const answer = ok(await sending);
  expect(await waitForFile(turnFiles(dir, T2).receipt, WAIT_MS)).toBe(true);
  rig.release();
  expect(seenToExit(runner)).toBe(true);

  const receipt: unknown = JSON.parse(readFileSync(turnFiles(dir, T2).receipt, "utf8"));
  expect(receipt).toMatchObject({ delivery: "steer", turn_id: "t0001" });
  expect(answer).toMatchObject({ delivery: "steer" });
}, 60_000);

test("a send after a runner died before writing its pid is run, not left to the launch grace", async () => {
  // A ps the runner asks about itself at startup stops it there, before its pid is in the lock.
  const bin = join(rig.base, "stop-at-startup");
  const marker = join(rig.base, "runner-pid");
  const signal = join(import.meta.dir, "support", "safe-signal.ts");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "ps"),
    `#!/bin/sh\nif [ "$4" = "$PPID" ] && [ ! -f '${marker}' ]; then '${process.execPath}' '${signal}' "$PPID" SIGSTOP || exit; printf '%s\\n' "$PPID" > '${marker}.tmp'; mv '${marker}.tmp' '${marker}'; fi\nexec /bin/ps "$@"\n`,
  );
  chmodSync(join(bin, "ps"), 0o755);
  const env = testEnv(rig);
  const parked = connect({
    home: rig.base,
    env: { ...env, ...noProcfs(rig.base), PATH: `${bin}:${env["PATH"] ?? ""}` },
  });
  const dir = await rig.thread({ mode: "print" });
  const thread = basename(dir);
  ok(await parked.thread_send({ thread, message: "initial" }));
  expect(await waitForFile(marker, WAIT_MS)).toBe(true);
  // The marker is renamed into place whole, so it always holds the runner's pid. A pid of 0 or
  // less would signal this process's whole group.
  const runner = Number(readFileSync(marker, "utf8"));
  expect(runner).toBeGreaterThan(0);
  stopped = runner;
  expect((await readLock(dir))?.pid).toBeUndefined();
  expect(endProcess(runner)).toBe(true);
  stopped = undefined;

  ok(await parked.thread_send({ thread, message: "after death" }));

  expect(await until(async () => !(await isLive(await readLock(dir))), [dir], WAIT_MS)).toBe(true);
  const states = (await readTurns(dir)).states.map((state) => state.status);
  expect(states).toEqual(["success", "success"]);
}, 60_000);
