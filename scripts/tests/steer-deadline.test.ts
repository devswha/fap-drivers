import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { connect } from "../sdk.ts";
import { waitForFile } from "../src/core/files.ts";
import { TurnId } from "../src/core/ids.ts";
import { steerAnswer, steerDeadline, type SteerClock } from "../src/core/send.ts";
import { openSteer, publishSettlement, settleSteer } from "../src/core/steers.ts";
import { readRecord } from "../src/core/store.ts";
import { testEnv } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";

// A steer has one 10 s deadline, taken before it is published; on a clock this test moves, its
// receipt is waited for only for what is left: all of it at once, 1 ms just before, none at it.

test("a steer waits for its receipt only for what is left of its one deadline", async () => {
  let now = 50_000;
  const asked: number[] = [];
  const settled = steerDeadline({
    now: () => now,
    waitFor: (_path, ms) => {
      asked.push(ms);
      return Promise.resolve(false);
    },
  });

  await settled("receipt");
  now += 9_999;
  await settled("receipt");
  now += 1;
  await settled("receipt");
  now += 5_000;
  await settled("receipt");

  expect(asked).toEqual([10_000, 1, 0, 0]);
});

test("a receipt that arrives just before the deadline settles the steer", async () => {
  let now = 0;
  const settled = steerDeadline({
    now: () => now,
    waitFor: (_path, ms) => Promise.resolve(ms > 0),
  });

  now = 9_999;
  const before = await settled("receipt");
  now = 10_000;
  const at = await settled("receipt");

  expect([before, at]).toEqual([true, false]);
});

// A clock this test moves, whose waits end when the file appears or when the test moves past them.
const movedClock = () => {
  let now = 0;
  const timers: { readonly at: number; readonly end: () => void }[] = [];
  const clock: SteerClock = {
    now: () => now,
    waitFor: (path, ms) =>
      new Promise<boolean>((resolve) => {
        if (ms <= 0) return resolve(existsSync(path));
        timers.push({ at: now + ms, end: () => resolve(existsSync(path)) });
        void waitForFile(path, 60_000).then((found) => found && resolve(true));
      }),
  };
  const move = (to: number): void => {
    now = to;
    for (const timer of timers.splice(0)) {
      if (timer.at <= now) timer.end();
      else timers.push(timer);
    }
  };
  return { clock, move };
};

const steerOn = async () => {
  const rig = makeRig();
  const dir = await rig.thread({ mode: "rpc" });
  const settings = connect({ env: testEnv(rig), home: rig.base }).settings;
  const record = await readRecord(dir);
  if (record === undefined) throw new Error("the thread has no record");
  const { slot } = await openSteer(dir, { target: TurnId("t0001"), message: "turn left" });
  return { rig, dir, settings, record, slot };
};

test("a receipt written 1 ms before the deadline is the steer's answer, and none comes before it", async () => {
  const { rig, dir, settings, record, slot } = await steerOn();
  try {
    const time = movedClock();
    let answered = false;
    const answer = steerAnswer(settings, record, slot, steerDeadline(time.clock)).then((sent) => {
      answered = true;
      return sent;
    });
    time.move(9_999);
    const early = answered;
    await settleSteer(dir, slot, { state: "applied", turn_id: TurnId("t0001") });
    await publishSettlement(dir, slot);

    expect(early).toBe(false);
    expect(await answer).toMatchObject({ delivery: "steer", turn_id: "t0001" });
  } finally {
    rig.dispose();
  }
});

test("a steer settled only after its deadline passed answers pending, whenever the answer is read", async () => {
  const { rig, dir, settings, record, slot } = await steerOn();
  try {
    // The deadline passes with no receipt; the settlement lands before the answer reads the slot.
    const late = async (): Promise<boolean> => {
      await settleSteer(dir, slot, { state: "applied", turn_id: TurnId("t0001") });
      await publishSettlement(dir, slot);
      return false;
    };

    expect(await steerAnswer(settings, record, slot, late)).toMatchObject({
      delivery: "steer",
      status: "pending",
    });
  } finally {
    rig.dispose();
  }
});

test("a steer with no receipt at its deadline answers pending", async () => {
  const { rig, settings, record, slot } = await steerOn();
  try {
    const time = movedClock();
    const answer = steerAnswer(settings, record, slot, steerDeadline(time.clock));
    time.move(10_000);

    expect(await answer).toMatchObject({ delivery: "steer", status: "pending" });
  } finally {
    rig.dispose();
  }
});
