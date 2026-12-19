import { afterEach, beforeEach, expect, test } from "bun:test";
import { waitForFile } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { openInbox } from "../src/core/turn-runner/inbox.ts";
import { openSteer, readSteer } from "../src/core/thread-store/steers.ts";
import { turnFiles } from "../src/core/thread-store/turns.ts";
import { WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A steer the inbox offered but the harness never took from it (the turn ended first) never
// left this process: it becomes the next turn, as a refused one does, and is not reported as a
// delivery nobody can confirm.

const T1 = TurnId("t0001");

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

test("a steer offered but never taken by the harness when the inbox closes becomes the next turn", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "a");
  const inbox = openInbox({
    threadDir: dir,
    target: T1,
    model: "m1",
    accepts: () => true,
    onApplied: () => undefined,
  });
  const { slot } = await openSteer(dir, { target: T1, message: "too late" });
  // Offered: marked dispatching and queued for the harness, which never reads it.
  expect(await waitForFile(turnFiles(dir, slot).steer_state, WAIT_MS)).toBe(true);

  await inbox.close();

  expect((await readSteer(dir, slot))?.outcome).toEqual({ delivery: "follow_up", turn_id: slot });
});

test("a read racing close cannot take a queued steer from the follow-up drain", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "a");
  const first = await openSteer(dir, { target: T1, message: "first" });
  const second = await openSteer(dir, { target: T1, message: "second" });
  const inbox = openInbox({
    threadDir: dir,
    target: T1,
    model: "m1",
    accepts: () => true,
    onApplied: () => undefined,
  });
  // The scanner offers in order: the second marker proves the first item is buffered.
  const scanned = await waitForFile(turnFiles(dir, second.slot).steer_state, WAIT_MS);
  const closing = inbox.close();
  const late = await inbox.steers[Symbol.asyncIterator]().next();
  await closing;
  expect(scanned).toBe(true);
  expect(late.done).toBe(true);
  for (const { slot } of [first, second]) {
    expect((await readSteer(dir, slot))?.outcome).toEqual({ delivery: "follow_up", turn_id: slot });
  }
});
