import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Harness } from "../sdk.ts";
import { waitForFile, writeJson } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { openSteer } from "../src/core/thread-store/steers.ts";
import { readResult, readTurns, turnFiles } from "../src/core/thread-store/turns.ts";
import { clientFor, ok, quiet, quietAll, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A steer takes a slot in the thread's queue, numbered like a turn. Every slot ends with a
// result.json: a steer that did not become a turn says there where its message went.

const T1 = TurnId("t0001");
const T2 = TurnId("t0002");
const T3 = TurnId("t0003");
const AT = "2026-11-29T00:00:00.000Z";
const REASON = "harness_unavailable: what the runner that took it said";

const slotResult = (dir: string, slot: TurnId): unknown =>
  JSON.parse(readFileSync(turnFiles(dir, slot).result, "utf8"));

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

test("a steer applied to the running turn ends its slot with a result naming that turn", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  rig.hold();
  await rig.queue(dir, "a");
  const running = runThread(dir);
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  const { slot } = await openSteer(dir, { target: T1, message: "turn left" });
  expect(await waitForFile(turnFiles(dir, slot).receipt, WAIT_MS)).toBe(true);
  rig.release();
  await running;

  const next = ok(await client.thread_send({ thread: basename(dir), message: "next" }));
  await quiet(client, basename(dir));

  expect(slot).toBe(T2);
  expect(next).toMatchObject({ turn_id: "t0003" });
  expect(slotResult(dir, T2)).toMatchObject({
    turn_id: "t0002",
    status: "steered",
    steered_into: "t0001",
    delivery: "steer",
  });
  const ended = [T1, T2, T3].map((turn) => slotResult(dir, turn));
  expect(ended).toMatchObject([
    { status: "success" },
    { status: "steered" },
    { status: "success" },
  ]);
  expect((await readTurns(dir)).states.map((state) => state.request.turn_id)).toEqual([T1, T3]);
}, 60_000);

test("a steer promoted to a turn ends its slot with that turn's own result", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "a");
  await runThread(dir);
  const { slot } = await openSteer(dir, { target: T1, message: "late" });

  await runThread(dir);

  expect(await readResult(dir, slot)).toMatchObject({
    turn_id: "t0002",
    status: "success",
    response: "echo: late",
  });
}, 60_000);

// What a runner left in a steer's slot, and what the slot's result says once the next runner
// has passed over the thread's steers: a steer settled with no result yet (a runner that died
// right after settling it, or a state folder from before steer slots had one) gets it then.
test.each([
  [
    "applied",
    { state: "applied", turn_id: "t0001", at: AT },
    false,
    { status: "steered", steered_into: "t0001", delivery: "steer" },
  ],
  [
    "possibly delivered",
    { state: "unknown", turn_id: "t0001", at: AT },
    false,
    { status: "steered", steered_into: "t0001", delivery: "uncertain" },
  ],
  [
    "being dispatched by a runner that died",
    { state: "dispatching", at: AT },
    false,
    { status: "steered", steered_into: "t0001", delivery: "uncertain" },
  ],
  ["failed", { state: "failed", error: REASON, at: AT }, false, { status: "error", error: REASON }],
  [
    "pending, under a runner that refuses the thread",
    undefined,
    true,
    { status: "error", error: expect.stringContaining("driver_changed") },
  ],
] as const)(
  "a steer left %s ends its slot with a result once the next runner has run",
  async (_case, state, refusing, result) => {
    const dir = await rig.thread({ mode: "rpc" });
    await rig.queue(dir, "a");
    await runThread(dir);
    const { slot } = await openSteer(dir, { target: T1, message: "late" });
    if (state !== undefined) await writeJson(turnFiles(dir, slot).steer_state, state);
    if (refusing) appendFileSync(join(rig.base, "echo-rpc.ts"), "// changed since the steer\n");

    await runThread(dir);

    expect(slotResult(dir, slot)).toMatchObject({ turn_id: slot, ...result });
  },
  60_000,
);
