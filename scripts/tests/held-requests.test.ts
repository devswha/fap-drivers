import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TurnId } from "../src/core/primitives/ids.ts";
import { heldRequests, type RequestLog } from "../src/core/requests/request-log.ts";
import { readJson } from "../src/core/disk/files.ts";
import { takeOverClaim, type Turns } from "../src/core/thread-store/turns.ts";

// A pending request can be answered only by the runner that raised it: listed while the lock's
// holder is the claimer of the request's turn, and not while any other process holds the lock.

const TURN = TurnId("t0001");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omo-held-"));
  mkdirSync(join(dir, "turns", TURN), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const claimedBy = (pid: number): void => {
  writeFileSync(
    join(dir, "turns", TURN, "claim.json"),
    JSON.stringify({ pid, at: "2026-12-01T00:00:00.000Z", intent: "run", protected_output: false }),
  );
};

const log: RequestLog = {
  pending: [
    {
      request_id: "r1",
      turn_id: TURN,
      at: "2026-12-01T00:00:00.000Z",
      request_kind: "question",
      title: "go on?",
      blocking: true,
    },
  ],
  resolved: new Map(),
};

const turnsHeldBy = (pid: number, live = true): Turns => ({
  states: [
    {
      request: {
        turn_id: TURN,
        message: "go",
        model: "m1",
        created_at: "2026-12-01T00:00:00.000Z",
      },
      status: "running",
    },
  ],
  steers: [],
  lock: { at: "2026-12-01T00:00:00.000Z", pid, generation: 2 },
  live,
});

test("a running turn claimed by the lock's holder has its request held", async () => {
  claimedBy(41);
  expect((await heldRequests(dir, log, turnsHeldBy(41))).map((each) => each.request_id)).toEqual([
    "r1",
  ]);
});

test("a running turn claimed by another process than the lock's holder has none", async () => {
  claimedBy(40);
  expect(await heldRequests(dir, log, turnsHeldBy(41))).toEqual([]);
});

test("a recovering runner takes over the claim and keeps what it said of the turn", async () => {
  writeFileSync(
    join(dir, "turns", TURN, "claim.json"),
    JSON.stringify({
      pid: 40,
      at: "2026-12-01T00:00:00.000Z",
      intent: "run",
      protected_output: true,
    }),
  );
  await takeOverClaim(dir, TURN);
  expect(await readJson(join(dir, "turns", TURN, "claim.json"))).toMatchObject({
    pid: process.pid,
    intent: "run",
    protected_output: true,
  });
  expect((await heldRequests(dir, log, turnsHeldBy(process.pid))).length).toBe(1);
});

test("no live holder, no held request", async () => {
  claimedBy(41);
  expect(await heldRequests(dir, log, turnsHeldBy(41, false))).toEqual([]);
});
