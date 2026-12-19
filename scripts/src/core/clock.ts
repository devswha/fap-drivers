// The clock the core's watch (tail.ts) and the link's pipes wait on: the real one by default, and in
// a test one the test moves (tests/support/virtual-clock.ts), so no test waits on real time.

export type Clock = {
  readonly now: () => number;
  /** Resolves `ms` from now, or at once when `signal` aborts. */
  readonly after: (ms: number, signal?: AbortSignal) => Promise<void>;
};

export const systemClock: Clock = {
  now: () => Date.now(),
  after: (ms, signal) =>
    new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      if (signal?.aborted === true) done();
      else signal?.addEventListener("abort", done, { once: true });
    }),
};
