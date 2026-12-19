import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Harness } from "../sdk.ts";
import { now, waitForFile, writeJson } from "../src/core/disk/files.ts";
import { fingerprint, remember } from "../src/core/receipts/idempotency.ts";
import { ThreadId, TurnId } from "../src/core/primitives/ids.ts";
import { lockPath } from "../src/core/process/lock.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { openSteer } from "../src/core/thread-store/steers.ts";
import { claimTurn, readResult, readTurns, turnFiles } from "../src/core/thread-store/turns.ts";
import { ops } from "../src/ops/index.ts";
import { clientFor, ok, quiet, quietAll, WAIT_MS } from "./support/client.ts";
import { armPsGate, startByPs, type PsGate } from "./support/ps-gate.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const T1 = TurnId("t0001");
const T2 = TurnId("t0002");
const AT = "2026-11-23T00:00:00.000Z";
// Not what a runner refusing a changed driver would say itself, so a receipt carrying it can
// only have taken it from the slot.
const REASON = "harness_unavailable: what the first runner said";

let rig: Rig;
let client: Harness;
let gate: PsGate | undefined;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

// A test that failed while a turn was held leaves it held: released first, so the wait for quiet
// ends and dispose (which also restores the environment for the next file) is always reached.
afterEach(async () => {
  gate?.close();
  gate = undefined;
  rig.release();
  await quietAll(client);
  rig.dispose();
});

// A steer whose sender has validated the thread and read its runner as live, held right there.
// The runner it saw is this test, which so decides what changes before the sender goes on:
// `resume` ends that runner, leaving its turn without a result, and lets the sender continue.
const heldSteer = async (dir: string) => {
  await rig.queue(dir, "a");
  await claimTurn(dir, T1);
  const lock = { at: now(), pid: process.pid, started_at: await startByPs(rig.base, process.pid) };
  await writeJson(lockPath(dir, 1), lock);
  const held = armPsGate(rig.base, process.pid);
  gate = held;
  const sending = client.thread_send({ thread: basename(dir), message: "late", delivery: "steer" });
  if (!(await waitForFile(held.observed, WAIT_MS)))
    throw new Error("the sender never read the lock");
  return {
    sending,
    resume: async (): Promise<void> => {
      await writeJson(lockPath(dir, 1), { ...lock, released_at: now() });
      held.open();
    },
  };
};

test("an rpc steer reaches the running turn and is receipted as a steer", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  rig.hold();
  await rig.queue(dir, "a");
  const running = runThread(dir);
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const { slot } = await openSteer(dir, { target: T1, message: "turn left" });
  expect(await waitForFile(turnFiles(dir, slot).receipt, WAIT_MS)).toBe(true);
  rig.release();
  await running;

  expect(JSON.parse(readFileSync(turnFiles(dir, slot).receipt, "utf8"))).toMatchObject({
    delivery: "steer",
    turn_id: "t0001",
  });
  expect((await readResult(dir, T1))?.response).toBe("echo: a steer: turn left");
  expect((await readTurns(dir)).states).toHaveLength(1);
}, 60_000);

test("a steer after its turn settled becomes exactly one queued turn in its slot", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "a");
  await runThread(dir);

  const { slot } = await openSteer(dir, { target: T1, message: "late" });
  await runThread(dir);

  expect(slot).toBe(T2);
  expect((await readResult(dir, T2))?.response).toBe("echo: late");
  expect(JSON.parse(readFileSync(turnFiles(dir, T2).receipt, "utf8"))).toMatchObject({
    delivery: "follow_up",
  });
  expect((await readTurns(dir)).states.map((state) => state.status)).toEqual([
    "success",
    "success",
  ]);
});

test("a steer published after its target's runner exited runs as one follow_up turn", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  const { sending, resume } = await heldSteer(dir);

  await resume();
  const sent = ok(await sending);
  await quiet(client, basename(dir));

  expect(sent).toMatchObject({ turn_id: "t0002", delivery: "follow_up" });
  expect(existsSync(turnFiles(dir, T2).steer)).toBe(true);
  expect((await readTurns(dir)).states.map((state) => state.status)).toEqual(["lost", "success"]);
  expect((await readResult(dir, T2))?.response).toBe("echo: late");
}, 60_000);

test("a steer taken by a runner that refuses a changed driver is receipted as failed, never left pending", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  const { sending, resume } = await heldSteer(dir);

  appendFileSync(join(rig.base, "echo-rpc.ts"), "// changed after the sender validated it\n");
  await resume();
  const sent = ok(await sending);
  await quiet(client, basename(dir));

  const receipt = turnFiles(dir, T2).receipt;
  const turns = await readTurns(dir);
  expect(sent).toMatchObject({
    delivery: "steer",
    status: "failed",
    reason: expect.stringContaining("driver_changed"),
    receipt_path: receipt,
  });
  expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject({
    delivery: "failed",
    error: expect.stringContaining("driver_changed"),
  });
  expect(turns.steers.map((steer) => steer.state)).toEqual(["failed"]);
  expect(turns.states.map((state) => state.status)).toEqual(["lost"]);
}, 60_000);

// What a runner that died between a steer's two writes leaves in its slot: the steer already
// settled there, and no receipt.
test.each([
  [
    "failed",
    "steer_state",
    { state: "failed", error: REASON, at: AT },
    false,
    { delivery: "failed", error: REASON },
  ],
  [
    "failed, by a next runner that refuses the thread itself",
    "steer_state",
    { state: "failed", error: REASON, at: AT },
    true,
    { delivery: "failed", error: REASON },
  ],
  [
    "applied",
    "steer_state",
    { state: "applied", turn_id: "t0001", at: AT },
    false,
    { delivery: "steer", turn_id: "t0001" },
  ],
  [
    "possibly delivered",
    "steer_state",
    { state: "unknown", turn_id: "t0001", at: AT },
    false,
    { delivery: "uncertain", turn_id: "t0001" },
  ],
  [
    "promoted to a turn",
    "request",
    { turn_id: "t0002", message: "late", model: "m1", created_at: AT },
    false,
    { delivery: "follow_up", turn_id: "t0002" },
  ],
] as const)(
  "a steer settled as %s whose receipt was never written is receipted by the next runner",
  async (_case, file, left, refusing, receipt) => {
    const dir = await rig.thread({ mode: "rpc" });
    await rig.queue(dir, "a");
    await runThread(dir);
    const { slot } = await openSteer(dir, { target: T1, message: "late" });
    await writeJson(turnFiles(dir, slot)[file], left);
    if (refusing) appendFileSync(join(rig.base, "echo-rpc.ts"), "// changed since that runner\n");

    await runThread(dir);

    expect(JSON.parse(readFileSync(turnFiles(dir, slot).receipt, "utf8"))).toMatchObject(receipt);
  },
);

test("a steer send repeated under its key answers failed from the slot while no receipt is written", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "a");
  const { slot } = await openSteer(dir, { target: T1, message: "late" });
  await writeJson(turnFiles(dir, slot).steer_state, { state: "failed", error: REASON, at: AT });
  const params = {
    thread: basename(dir),
    message: "late",
    delivery: "steer",
    idempotency_key: "k1",
  } as const;
  const call = { op: "thread_send", key: "k1", params: ops.thread_send.parse(params) };
  await remember(client.settings.stateDir, call, {
    thread: ThreadId(params.thread),
    turn_id: slot,
  });

  const sent = ok(await client.thread_send(params));

  expect(sent).toMatchObject({ delivery: "steer", status: "failed", reason: REASON });
  expect(existsSync(turnFiles(dir, slot).receipt)).toBe(false);
});

test("a steer send repeated under its key answers the reason its receipt kept when its state has none", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "a");
  const { slot } = await openSteer(dir, { target: T1, message: "late" });
  await writeJson(turnFiles(dir, slot).steer_state, { state: "failed", at: AT });
  await writeJson(turnFiles(dir, slot).receipt, { delivery: "failed", error: REASON, at: AT });
  const params = {
    thread: basename(dir),
    message: "late",
    delivery: "steer",
    idempotency_key: "k2",
  } as const;
  const call = { op: "thread_send", key: "k2", params: ops.thread_send.parse(params) };
  await remember(client.settings.stateDir, call, {
    thread: ThreadId(params.thread),
    turn_id: slot,
  });

  const sent = ok(await client.thread_send(params));

  expect(sent).toMatchObject({ delivery: "steer", status: "failed", reason: REASON });
});

test("a keyed steer whose sender died before indexing it is found again, not injected twice", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "a");
  const params = {
    thread: basename(dir),
    message: "late",
    delivery: "steer",
    idempotency_key: "k3",
  } as const;
  const call = { op: "thread_send", key: "k3", params: ops.thread_send.parse(params) };
  // The dead sender published its steer with its key, and never wrote the index entry.
  const { slot } = await openSteer(dir, {
    target: T1,
    message: "late",
    idempotency_key: "k3",
    idempotency_fingerprint: fingerprint(call),
  });
  await writeJson(turnFiles(dir, slot).steer_state, { state: "failed", error: REASON, at: AT });

  const sent = ok(await client.thread_send(params));

  expect(sent).toMatchObject({ delivery: "steer", status: "failed", reason: REASON });
  expect(String(Reflect.get(sent, "receipt_path"))).toContain(`/turns/${slot}/`);
  expect((await readTurns(dir)).steers.map((steer) => steer.slot)).toEqual([slot]);
});

test.each([
  ["rpc", "steer", "t0001"],
  ["print", "follow_up", "t0002"],
] as const)(
  "auto on a running %s thread is a %s: a harness that steers is steered, another queues",
  async (mode, delivery, turn_id) => {
    const dir = await rig.thread({ mode });
    rig.hold();
    await rig.queue(dir, "a");
    const running = runThread(dir);
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

    // Answered while the turn is still held: a steer once the harness took it, a queue at once.
    const sent = ok(await client.thread_send({ thread: basename(dir), message: "also" }));
    rig.release();
    await running;
    await quiet(client, basename(dir));

    expect(sent).toMatchObject({ delivery, turn_id });
  },
  60_000,
);
