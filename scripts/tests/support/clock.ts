import type { FleetClock } from "../../src/core/fleet/fleet-stream.ts";

type Sleeper = { readonly at: number; readonly wake: () => void };

// A clock that moves only when the test ticks it. A stream that starts its next wait has finished
// its refresh, which is how a tick knows when to return.
export const fakeClock = () => {
  let time = Date.parse("2026-11-24T00:00:00.000Z");
  let sleepers: Sleeper[] = [];
  let waiting: (() => void)[] = [];
  const clock: FleetClock = {
    now: () => time,
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        const sleeper = { at: time + ms, wake: resolve };
        sleepers.push(sleeper);
        signal.addEventListener(
          "abort",
          () => {
            sleepers = sleepers.filter((each) => each !== sleeper);
            resolve();
          },
          { once: true },
        );
        const told = waiting;
        waiting = [];
        for (const tell of told) tell();
      }),
  };
  return {
    clock,
    pending: () => sleepers.length,
    // Moves time on and waits until the stream has refreshed and waits again.
    tick: async (ms: number) => {
      const back = new Promise<void>((resolve) => waiting.push(resolve));
      time += ms;
      const due = sleepers.filter((each) => each.at <= time);
      sleepers = sleepers.filter((each) => each.at > time);
      for (const sleeper of due) sleeper.wake();
      await back;
    },
  };
};
