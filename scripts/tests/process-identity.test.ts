import { afterEach, expect, test } from "bun:test";
import { readLock } from "../src/core/process/lock.ts";
import {
  OWN_START_BACKOFF_MS,
  readProcessStart,
  requireOwnStart,
  ZOMBIE,
} from "../src/core/process/process-identity.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { hidePs } from "./support/ps-gate.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { virtualClock } from "./support/virtual-clock.ts";

let rig: Rig | undefined;

afterEach(() => {
  rig?.dispose();
  rig = undefined;
});

test("readProcessStart retries transient undefined reads with virtual backoff and succeeds", async () => {
  const time = virtualClock();
  let calls = 0;
  const reading = readProcessStart(12345, {
    clock: time.clock,
    alive: () => true,
    read: () => {
      calls += 1;
      return Promise.resolve(calls < 3 ? undefined : "utc:Mon Nov 23 10:00:00 2026");
    },
  });

  await time.advance(OWN_START_BACKOFF_MS);
  await time.advance(OWN_START_BACKOFF_MS * 2);

  expect({ started: await reading, calls }).toEqual({
    started: "utc:Mon Nov 23 10:00:00 2026",
    calls: 3,
  });
});

test("readProcessStart stops early without sleeping once the process dies or becomes a zombie", async () => {
  const time = virtualClock();
  let calls = 0;
  const dead = await readProcessStart(12345, {
    clock: time.clock,
    alive: () => false,
    read: () => {
      calls += 1;
      return Promise.resolve(undefined);
    },
  });
  const zombie = await readProcessStart(12345, {
    clock: time.clock,
    alive: () => true,
    read: () => Promise.resolve(ZOMBIE),
  });

  expect({ dead, calls, zombie }).toEqual({ dead: undefined, calls: 1, zombie: ZOMBIE });
});

test("requireOwnStart refuses explicitly when retries return undefined or ZOMBIE", async () => {
  const time = virtualClock();
  const pending = requireOwnStart({
    clock: time.clock,
    alive: () => true,
    read: () => Promise.resolve(undefined),
  });
  const outcome = pending.then(
    () => "ok",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  await time.advance(OWN_START_BACKOFF_MS);
  await time.advance(OWN_START_BACKOFF_MS * 2);
  await time.advance(OWN_START_BACKOFF_MS * 3);

  expect(await outcome).toContain("refusing to write an unidentifiable PID-only lock");

  const zombieError = await requireOwnStart({
    clock: time.clock,
    alive: () => true,
    read: () => Promise.resolve(ZOMBIE),
  }).then(
    () => "ok",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );
  expect(zombieError).toContain("refusing to write an unidentifiable PID-only lock");
});

test("runThread fails explicitly and writes no PID-only lock when own start time cannot be read", async () => {
  rig = makeRig();
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "should not run");
  const restore = hidePs(rig.base);
  let thrown = "";
  try {
    await runThread(dir);
  } catch (error) {
    thrown = error instanceof Error ? error.message : String(error);
  } finally {
    restore();
  }

  expect(thrown).toContain("refusing to write an unidentifiable PID-only lock");
  expect(await readLock(dir)).toBeUndefined();
});
