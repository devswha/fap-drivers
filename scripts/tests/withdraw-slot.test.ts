import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TurnId } from "../src/core/primitives/ids.ts";
import { hasRetainedSlots, reserveSlot, withdrawSlot } from "../src/core/thread-store/slots.ts";
import { openSteer } from "../src/core/thread-store/steers.ts";
import { claimTurn, openTurn, readTurns } from "../src/core/thread-store/turns.ts";
import { promote } from "../src/core/turn-runner/inbox.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "withdraw-slot-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const next = () => openTurn(dir, { message: "replacement", model: "test" });
const steer = () => openSteer(dir, { target: TurnId("t0001"), message: "withdrawn" });

test("a stale inbox promotion cannot overwrite a replacement turn", async () => {
  await openTurn(dir, { message: "target", model: "test" });
  const snapshot = await steer();
  await withdrawSlot(dir, snapshot.slot);
  const replacement = await next();
  await promote(dir, snapshot, "test");
  const { states, steers } = await readTurns(dir);
  expect(states.map((state) => state.request.message)).toEqual(["target", "replacement"]);
  expect(steers).toEqual([]);
  expect(replacement.turn_id).not.toBe(snapshot.slot);
});

test("a stale runner cannot take a new message with a withdrawn turn's id", async () => {
  const snapshot = await openTurn(dir, { message: "withdrawn", model: "test" });
  await withdrawSlot(dir, snapshot.turn_id);
  const replacement = await next();
  expect(await claimTurn(dir, snapshot.turn_id)).toBe(false);
  expect((await readTurns(dir)).states).toEqual([{ request: replacement, status: "queued" }]);
});

test("withdrawal preserves a runner claim and a completed promotion", async () => {
  const first = await next();
  expect(await claimTurn(dir, first.turn_id)).toBe(true);
  const offered = await steer();
  await promote(dir, offered, "test");
  await withdrawSlot(dir, first.turn_id);
  await withdrawSlot(dir, offered.slot);
  expect((await readTurns(dir)).states.map((state) => state.request.turn_id)).toEqual([
    first.turn_id,
    offered.slot,
  ]);
});

test("failed create cleanup ignores withdrawals but keeps unpublished reservations", async () => {
  const first = await next();
  await withdrawSlot(dir, first.turn_id);
  const offered = await steer();
  await withdrawSlot(dir, offered.slot);
  expect(await hasRetainedSlots(dir)).toBe(false);
  await reserveSlot(dir);
  expect(await hasRetainedSlots(dir)).toBe(true);
});
