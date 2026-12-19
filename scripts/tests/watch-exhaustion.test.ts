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
