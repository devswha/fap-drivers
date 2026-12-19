import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeJson } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { lockWriter } from "../src/core/turn-runner/lifetime.ts";
import {
  admitRunner,
  claimLock,
  lockPath,
  recordSpawn,
  releaseLock,
  takeGeneration,
  updateLock,
  type Liveness,
} from "../src/core/process/lock.ts";
import { openSteer } from "../src/core/thread-store/steers.ts";
import {
  claimTurn,
  finishTurn,
  openTurn,
  readResult,
  readTurns,
} from "../src/core/thread-store/turns.ts";
import { hidePs, startByPs } from "./support/ps-gate.ts";
import { makeZombie } from "./support/zombie.ts";

const RUNNER = 4242;
// Starts in the form the core records (boot id, ticks since boot): two of them can be compared.
const STARTED = "boot:00000000-0000-4000-8000-000000000001:1000";
const LAUNCHED = Date.parse("2026-11-23T00:00:00.000Z");

let dir: string;
let processes: Map<number, string>;
let clock: number;

const liveness: Liveness = {
  alive: (pid) => processes.has(pid),
  startedAt: (pid) => Promise.resolve(processes.get(pid)),
  now: () => clock,
};

const runnerLock = { at: new Date(LAUNCHED).toISOString(), pid: RUNNER, started_at: STARTED };
const lockNames = (): string[] => readdirSync(dir).filter((name) => name.startsWith("runner."));
const turn = (message: string) => ({ message, model: "m" });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omo-harness-turns-"));
  processes = new Map([[RUNNER, STARTED]]);
  clock = LAUNCHED;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("two concurrent sends reserve consecutive turn slots", async () => {
  const opened = await Promise.all([openTurn(dir, turn("a")), openTurn(dir, turn("b"))]);

  expect(opened.map((request) => String(request.turn_id)).sort()).toEqual(["t0001", "t0002"]);
});

test("a claimed turn without a result is running while its runner lives and lost after", async () => {
  const { turn_id } = await openTurn(dir, turn("a"));
  await claimTurn(dir, turn_id);
  await updateLock(dir, 1, runnerLock);
  const running = await readTurns(dir, liveness);

  processes.delete(RUNNER);
  const lost = await readTurns(dir, liveness);

  expect([running.states[0]?.status, lost.states[0]?.status]).toEqual(["running", "lost"]);
});

test("a steer slot is listed with its state and never as a turn", async () => {
  const first = await openTurn(dir, turn("a"));
  const steer = await openSteer(dir, { target: first.turn_id, message: "now" });

  const next = await openTurn(dir, turn("b"));
  const turns = await readTurns(dir, liveness);

  expect(steer.slot).toBe(TurnId("t0002"));
  expect(next.turn_id).toBe(TurnId("t0003"));
  expect(turns.states.map((state) => String(state.request.turn_id))).toEqual(["t0001", "t0003"]);
  expect(turns.steers.map((slot) => [String(slot.slot), slot.state])).toEqual([
    ["t0002", "pending"],
  ]);
});

test("a result keeps the harness status and the cost", async () => {
  const { turn_id } = await openTurn(dir, turn("a"));

  await finishTurn(dir, {
    turn_id,
    status: "success",
    response: "done",
    ended_at: "2026-11-23T00:00:01.000Z",
    harness_status: "completed",
    cost_usd: 0.25,
  });

  expect(await readResult(dir, turn_id)).toMatchObject({
    harness_status: "completed",
    cost_usd: 0.25,
  });
});

test("two takers of the same stale generation: exactly one creates it", async () => {
  await updateLock(dir, 1, runnerLock);
  processes.delete(RUNNER);

  const claims = await Promise.all([
    takeGeneration(dir, 2, { at: "a", launcher: 1 }),
    takeGeneration(dir, 2, { at: "b", launcher: 2 }),
  ]);

  expect(claims.map((claim) => claim.kind).sort()).toEqual(["lost", "won"]);
  expect(lockNames().sort()).toEqual(["runner.1.json", "runner.2.json"]);
});

test("a live runner keeps its lock", async () => {
  await updateLock(dir, 1, runnerLock);

  const claim = await claimLock(dir, { at: "x", launcher: 1 }, liveness);

  expect(claim).toEqual({ kind: "lost" });
  expect(lockNames()).toEqual(["runner.1.json"]);
});

test("a released lock is claimed as the next generation", async () => {
  await releaseLock(dir, 1, runnerLock);

  expect(await claimLock(dir, { at: "x", launcher: 1 }, liveness)).toEqual({
    kind: "won",
    generation: 2,
  });
});

test("a reused pid with another start time does not hold the lock", async () => {
  await updateLock(dir, 1, runnerLock);
  processes.set(RUNNER, "boot:00000000-0000-4000-8000-000000000001:2000");

  expect(await claimLock(dir, { at: "x", launcher: 1 }, liveness)).toEqual({
    kind: "won",
    generation: 2,
  });
});

// A killed runner stays a zombie until its parent reaps it; a send right after the kill met it
// alive with its own start time and started no runner, so the cut turn never ended.
test("a killed runner that is not yet reaped does not hold the lock", async () => {
  const zombie = await makeZombie(dir);
  try {
    const { pid, started_at } = zombie;
    if (started_at === undefined) throw new Error("no start time for the live runner");
    await updateLock(dir, 1, { at: "x", pid, started_at, turn_id: TurnId("t0001") });

    expect(await claimLock(dir, { at: "x", launcher: 1 })).toEqual({ kind: "won", generation: 2 });
  } finally {
    zombie.dispose();
  }
}, 30_000);

test("a contender that cannot read the start time of a runner serving a turn loses its claim", async () => {
  const { turn_id } = await openTurn(dir, turn("a"));
  await claimTurn(dir, turn_id);
  await updateLock(dir, 1, runnerLock);
  const blind: Liveness = { ...liveness, startedAt: () => Promise.resolve(undefined) };

  const claim = await claimLock(dir, { at: "x", launcher: 1 }, blind);
  const turns = await readTurns(dir, blind);

  expect(claim).toEqual({ kind: "lost" });
  expect(turns.states.map((state) => state.status)).toEqual(["running"]);
});

test("a contender that cannot start the process table utility loses its claim to a live runner", async () => {
  const started_at = await startByPs(dir, process.pid);
  await writeJson(lockPath(dir, 1), { at: runnerLock.at, pid: process.pid, started_at });
  const restore = hidePs(dir);

  const claim = await claimLock(dir, { at: "x", launcher: 1 }).finally(restore);

  expect(claim).toEqual({ kind: "lost" });
  expect(lockNames()).toEqual(["runner.1.json"]);
});

test("an unrecorded launch holds while its launcher lives, past the grace, and no longer", async () => {
  processes.set(7, "launcher");
  await updateLock(dir, 1, { at: new Date(LAUNCHED).toISOString(), launcher: 7 });
  clock = LAUNCHED + 3_600_000;
  const living = await claimLock(dir, { at: "x", launcher: 8 }, liveness);

  processes.delete(7);
  const gone = await claimLock(dir, { at: "x", launcher: 8 }, liveness);

  expect([living.kind, gone.kind]).toEqual(["lost", "won"]);
});

test("a launch recorded without a pid holds for the launch grace and no longer", async () => {
  await updateLock(dir, 1, { at: new Date(LAUNCHED).toISOString(), launcher: 7 });
  await recordSpawn(dir, 1);
  clock = LAUNCHED + 29_999;
  const inside = await claimLock(dir, { at: "x", launcher: 8 }, liveness);

  clock = LAUNCHED + 30_000;
  const after = await claimLock(dir, { at: "x", launcher: 8 }, liveness);

  expect([inside.kind, after.kind]).toEqual(["lost", "won"]);
});

test("a launcher's lock past its grace stays with the runner already admitted into it", async () => {
  await updateLock(dir, 1, { at: new Date(LAUNCHED).toISOString(), launcher: 7 });
  const admitted = await admitRunner(dir, 1, runnerLock);
  clock = LAUNCHED + 30_000;

  const claim = await claimLock(dir, { at: "x", launcher: 8 }, liveness);

  expect([admitted, claim.kind]).toEqual([true, "lost"]);
});

test("a runner is not admitted into a generation a taker superseded", async () => {
  await updateLock(dir, 1, { at: new Date(LAUNCHED).toISOString(), launcher: 7 });
  clock = LAUNCHED + 30_000;
  const claim = await claimLock(dir, { at: "x", launcher: 8 }, liveness);

  const admitted = await admitRunner(dir, 1, runnerLock);

  expect([claim.kind, admitted]).toEqual(["won", false]);
});

test("a child pid learnt after the runner released its lock never revives the lock", async () => {
  const writer = lockWriter({ threadDir: dir, generation: 1, lock: runnerLock });
  await writer.release();

  await writer.setLock({ child_pid: 9 });

  expect(await claimLock(dir, { at: "x", launcher: 1 }, liveness)).toEqual({
    kind: "won",
    generation: 2,
  });
});

test("a generation pruned between the listing and the read is listed again, never read as no lock", async () => {
  await updateLock(dir, 1, runnerLock);
  let listings = 0;
  const racing: Liveness = {
    ...liveness,
    generations: async () => {
      listings += 1;
      if (listings > 1) return [2];
      writeFileSync(join(dir, "runner.2.json"), JSON.stringify(runnerLock));
      rmSync(join(dir, "runner.1.json"));
      return [1];
    },
  };

  const claim = await claimLock(dir, { at: "x", launcher: 1 }, racing);

  expect(claim).toEqual({ kind: "lost" });
  expect(lockNames()).toEqual(["runner.2.json"]);
});

// A runner that releases its lock, or starts a step, after its thread was removed (a test's
// cleanup, a deleted state folder) fails there; it never makes the folder again.
test("a late state write into a removed thread folder fails and leaves it removed", async () => {
  const gone = join(dir, "gone-thread");
  mkdirSync(join(gone, "turns"), { recursive: true });
  rmSync(gone, { recursive: true, force: true });

  const released = releaseLock(gone, 1, { at: "x", pid: 1 }).then(
    () => "written",
    (error: unknown) => (error instanceof Error && "code" in error ? String(error.code) : "other"),
  );

  expect(await released).toBe("ENOENT");
  expect(existsSync(gone)).toBe(false);
});
