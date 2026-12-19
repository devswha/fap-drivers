import type { Clock } from "../../src/link/pipe.ts";

// Time for the Link kit: a clock that moves only when a test moves it, and a way to let what is
// already queued run while no time passes.

/** Lets every task already queued run, the event loop's own turns included; no time passes. */
export const settle = async (turns = 8): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1)
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
};

type Timer = { readonly at: number; readonly fire: () => void };

/**
 * A clock that moves only when a test moves it. A move waits for the timer it is about to be armed,
 * however many steps the code takes before it arms it: no fixed number of turns stands in for them.
 */
export const virtualClock = (start = Date.parse("2026-11-28T00:00:00.000Z")) => {
  let time = start;
  let timers: Timer[] = [];
  // Each wait for a timer is woken whenever one is armed, and looks again.
  let wakes: (() => void)[] = [];
  const clock: Clock = {
    now: () => time,
    after: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted === true) {
          resolve();
          return;
        }
        const timer = { at: time + ms, fire: resolve };
        timers.push(timer);
        const woken = wakes;
        wakes = [];
        for (const wake of woken) wake();
        signal?.addEventListener(
          "abort",
          () => {
            timers = timers.filter((each) => each !== timer);
            resolve();
          },
          { once: true },
        );
      }),
  };
  const armed = async (wanted: (at: number) => boolean): Promise<void> => {
    while (!timers.some((timer) => wanted(timer.at)))
      await new Promise<void>((resolve) => {
        wakes.push(resolve);
      });
  };
  // Moves time to `end` and fires what fell due, in order. A move meant to stop short of every
  // timer fails on one that falls due on the way.
  const moveTo = async (end: number, firing: boolean): Promise<void> => {
    const due = timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at);
    const [first] = due;
    if (!firing && first !== undefined)
      throw new Error(
        `a timer falls due ${first.at - time} ms on, inside a move of ${end - time} ms`,
      );
    time = end;
    timers = timers.filter((timer) => timer.at > end);
    for (const timer of due) timer.fire();
    if (firing) await settle();
  };
  return {
    clock,
    /**
     * Moves time on by `ms` once a timer falls due within it, fires every timer that fell due, and
     * lets what that woke run.
     */
    advance: async (ms: number): Promise<void> => {
      const end = time + ms;
      await armed((at) => at <= end);
      await moveTo(end, true);
    },
    /**
     * Moves time on by `ms` toward a timer, once one is armed that falls due at its end or later;
     * the move fails when that timer, or any other, falls due within it.
     */
    approach: async (ms: number): Promise<void> => {
      const end = time + ms;
      await armed((at) => at >= end);
      await moveTo(end, false);
    },
    /** Moves time on by `ms` with no timer armed, for a clause that shows time alone does nothing. */
    pass: (ms: number): Promise<void> => moveTo(time + ms, false),
  };
};
