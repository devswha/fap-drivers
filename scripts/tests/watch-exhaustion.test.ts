import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import {
  systemWatching,
  UNWATCHED_RESCAN_MS,
  watchPaths,
  type Watching,
} from "../src/core/disk/tail.ts";

// When the system has no inotify instance or watch left, fs.watch throws EMFILE or ENOSPC. The
// follower then lives on the rescan, which comes sooner while a path is unwatched; any other
// failure of the watch is still an error (code-yeongyu/fap-drivers#5).

const failing = (code: string): Error =>
  Object.assign(new Error(`${code}: watch failed`), { code, syscall: "watch" });

const throwingWith = (code: string, waits: number[]): Watching => ({
  ...systemWatching,
  watch: () => {
    throw failing(code);
  },
  after: (ms) => {
    waits.push(ms);
    return Promise.resolve();
  },
});

for (const code of ["EMFILE", "ENOSPC"])
  test(`a watch the system has none left for (${code}) leaves the follower on a sooner rescan`, async () => {
    const waits: number[] = [];

    const changes = watchPaths([tmpdir()], 5_000, throwingWith(code, waits));
    await changes.next();
    changes.close();

    expect(waits).toEqual([UNWATCHED_RESCAN_MS]);
  });

test("a rescan shorter than the unwatched one is kept", async () => {
  const waits: number[] = [];

  const changes = watchPaths([tmpdir()], 50, throwingWith("EMFILE", waits));
  await changes.next();
  changes.close();

  expect(waits).toEqual([50]);
});

test("any other failure of the watch is still an error", () => {
  expect(() => watchPaths([tmpdir()], 5_000, throwingWith("EACCES", []))).toThrow("EACCES");
});

test("a late watch failure releases earlier handles even after a rescan fallback", () => {
  const denied = failing("EACCES");
  const closed: number[] = [];
  let opened = 0;
  const watching: Watching = {
    ...systemWatching,
    watch: () => {
      const index = opened++;
      if (index === 1) throw failing("ENOSPC");
      if (index === 3) throw denied;
      return { close: () => closed.push(index) };
    },
  };
  const paths = [tmpdir(), import.meta.dir, import.meta.path, process.execPath];
  let failure: unknown;
  try {
    watchPaths(paths, 5000, watching);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBe(denied);
  expect(closed).toEqual([0, 2]);
  const retry = watchPaths(paths, 5000, watching);
  retry.close();
  expect(closed).toEqual([0, 2, 4, 5, 6, 7]);
});

test("a partially watched group keeps its live handle until the first close", async () => {
  const waits: number[] = [];
  let closed = 0;
  const changes = watchPaths([tmpdir(), import.meta.dir], 5000, {
    ...throwingWith("EMFILE", waits),
    watch: (path) => {
      if (path === import.meta.dir) throw failing("EMFILE");
      return { close: () => closed++ };
    },
  });
  await changes.next();
  expect(waits).toEqual([UNWATCHED_RESCAN_MS]);
  expect(closed).toBe(0);
  changes.close();
  changes.close();
  expect(closed).toBe(1);
});

test("a failed close cannot strand the waiter or prevent a sibling close", async () => {
  const closed: string[] = [];
  const paths = [tmpdir(), import.meta.dir];
  let pending: AbortSignal | undefined;
  const changes = watchPaths(paths, 5000, {
    ...systemWatching,
    watch: (path) => ({
      close: () => {
        closed.push(path);
        if (path === tmpdir()) throw failing("EIO");
      },
    }),
    after: (_, signal) => {
      pending = signal;
      return new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    },
  });
  const next = changes.next();
  expect(() => changes.close()).toThrow("EIO");
  expect(pending?.aborted).toBe(true);
  await next;
  changes.close();
  expect(closed).toEqual(paths);
});

for (const action of ["poke", "close"] as const) {
  test(`${action} wakes every caller already waiting on the group`, async () => {
    const rescans: AbortSignal[] = [];
    const changes = watchPaths([], 5000, {
      ...systemWatching,
      after: (_, signal) => {
        if (signal) rescans.push(signal);
        return new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
      },
    });
    const pending = [changes.next(), changes.next()];
    changes[action]();
    expect(rescans.filter((signal) => !signal.aborted)).toHaveLength(0);
    await Promise.all(pending);
    changes.close();
  });
}

test("a late rescan cannot consume a second notice before the caller rearms", async () => {
  const timer = Promise.withResolvers<void>();
  let scheduled = 0;
  const changes = watchPaths([], 5000, {
    ...systemWatching,
    after: () => {
      scheduled++;
      return timer.promise;
    },
  });
  try {
    const first = changes.next();
    changes.poke();
    changes.poke();
    timer.resolve();
    await first;
    await changes.next();
    expect(scheduled).toBe(1);
  } finally {
    changes.close();
  }
});

test("a rollback failure preserves the acquisition error and the close error", () => {
  const denied = failing("EACCES");
  const cleanup = failing("EIO");
  const watching: Watching = {
    ...systemWatching,
    watch: (path) => {
      if (path === import.meta.dir) throw denied;
      return {
        close: () => {
          throw cleanup;
        },
      };
    },
  };
  let failure: unknown;
  try {
    watchPaths([tmpdir(), import.meta.dir], 5000, watching);
  } catch (error) {
    failure = error;
  }
  if (!(failure instanceof AggregateError)) throw new Error("missing watch failures");
  expect(failure.errors).toEqual([denied, cleanup]);
});
