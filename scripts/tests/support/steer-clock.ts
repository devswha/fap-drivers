import { existsSync } from "node:fs";
import { waitForFile } from "../../src/core/disk/files.ts";
import type { SteerClock } from "../../src/core/calls/send.ts";

// A steer's clock that moves only when a test moves it: a wait on it ends when its file appears or
// when the test moves past it.
export const movedClock = () => {
  let now = 0;
  const timers: { readonly at: number; readonly end: () => void }[] = [];
  const wakes: (() => void)[] = [];
  const clock: SteerClock = {
    now: () => now,
    waitFor: (path, ms) =>
      new Promise<boolean>((resolve) => {
        if (ms <= 0) {
          resolve(existsSync(path));
          return;
        }
        timers.push({ at: now + ms, end: () => resolve(existsSync(path)) });
        for (const wake of wakes.splice(0)) wake();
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
  /** Resolves once something waits on this clock, however many steps it takes to start waiting. */
  const armed = async (): Promise<void> => {
    while (timers.length === 0)
      await new Promise<void>((resolve) => {
        wakes.push(resolve);
      });
  };
  return { clock, move, armed };
};
