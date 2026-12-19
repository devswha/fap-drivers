import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { relayAllowance, untilStalled, type StallClock } from "../src/conformance/waits.ts";
import { makeRig } from "./support/rig.ts";

// A clause's wait on a held thread is judged by recovery: only a new mark restarts it, so a holder
// that repeats itself stalls at the bound, and not a moment before. The clock is this test's.

const clock = () => {
  let now = 0;
  const wakes: (() => void)[] = [];
  let asked: ((ms: number) => void) | undefined;
  const fake: StallClock = {
    now: () => now,
    sleep: (ms) => {
      asked?.(ms);
      asked = undefined;
      return { done: new Promise<void>((resolve) => wakes.push(resolve)), cancel: () => undefined };
    },
  };
  return {
    fake,
    /** The next sleep the watch asks for, in ms. */
    slept: () =>
      new Promise<number>((resolve) => {
        asked = resolve;
      }),
    /** Moves the clock to `at` and wakes the watch. */
    at: (at: number) => {
      now = at;
      for (const wake of wakes.splice(0)) wake();
    },
  };
};

test("a holder that repeats itself stalls at the bound, not before", async () => {
  const time = clock();
  const first = time.slept();
  const watch = untilStalled(
    async () => false,
    async () => "running",
    [],
    1_000,
    time.fake,
  );
  expect(await first).toBe(1_000);

  const before = time.slept();
  time.at(999);
  expect(await before).toBe(1);
  time.at(1_000);

  expect(await watch).toBe(false);
});

test("a new mark just before the bound restarts the watch", async () => {
  const time = clock();
  let mark = "claimed";
  const first = time.slept();
  const watch = untilStalled(
    async () => false,
    async () => mark,
    [],
    1_000,
    time.fake,
  );
  expect(await first).toBe(1_000);

  const renewed = time.slept();
  mark = "taken over";
  time.at(999);
  expect(await renewed).toBe(1_000);
  time.at(1_999);

  expect(await watch).toBe(false);
});

test("a result ends the watch as soon as it is there", async () => {
  const time = clock();
  let ended = false;
  const first = time.slept();
  const watch = untilStalled(
    async () => ended,
    async () => "running",
    [],
    1_000,
    time.fake,
  );
  expect(await first).toBe(1_000);

  ended = true;
  time.at(10);

  expect(await watch).toBe(true);
});

test("a relay thread's bound counts the polls of the interval its driver uses, set or not", async () => {
  const rig = makeRig();
  try {
    const local = await rig.thread({ mode: "print" });
    const relay = await rig.thread({ mode: "print" });
    const record = join(relay, "thread.json");
    writeFileSync(
      record,
      JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), device: "d" }),
    );

    const omitted = await relayAllowance(relay, {});
    const explicit = await relayAllowance(relay, { FAP_DRIVERS_RELAY_POLL_MS: "3000" });
    const instant = await relayAllowance(relay, { FAP_DRIVERS_RELAY_POLL_MS: "0" });

    expect([omitted, explicit, instant]).toEqual([60_000, 60_000, 0]);
    expect(await relayAllowance(local, {})).toBe(0);
  } finally {
    rig.dispose();
  }
});
