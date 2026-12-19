import { existsSync } from "node:fs";
import type { TurnId } from "../core/ids.ts";
import { readLock } from "../core/lock.ts";
import { readRecord } from "../core/store.ts";
import { RESCAN_MS, watchPaths } from "../core/tail.ts";
import { turnFiles } from "../core/turns.ts";
import { relayPollMs } from "../drivers/omo.ts";

// Long enough for a loaded machine; a wait that runs out is a failed clause, never a pass.
export const WAIT_MS = 30_000;

// How a clause waits: on a condition re-checked at every change, on a holder judged by its
// recovery steps, and on a killed process to be gone.

// A watch that never rescans: only a change of its paths wakes it (the longest timer there is).
const NO_RESCAN_MS = 2_147_483_647;

const waitOn =
  (rescan_ms: number) =>
  async (
    check: () => Promise<boolean>,
    paths: readonly string[],
    ms = WAIT_MS,
  ): Promise<boolean> => {
    const deadline = Date.now() + ms;
    const changes = watchPaths(paths, rescan_ms);
    try {
      for (;;) {
        if (await check()) return true;
        const left = deadline - Date.now();
        if (left <= 0) return false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          changes.next(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, left);
          }),
        ]);
        clearTimeout(timer);
      }
    } finally {
      changes.close();
    }
  };

/**
 * Resolves true once `check` holds, re-checking on every change of `paths` and on the watch's
 * periodic rescan (a change some platform never reports), false at the deadline.
 */
export const until = waitOn(RESCAN_MS);

/**
 * Resolves true once `check` holds, false at the deadline. `check` runs at the start, on each
 * change of `paths` and once at the deadline, never on a timer between: for paths that exist and
 * whose watch reports every change.
 */
export const untilEvent = waitOn(NO_RESCAN_MS);

/** The clock a stall watch reads; a test moves it to stand just before or at the bound. */
export type StallClock = {
  readonly now: () => number;
  readonly sleep: (ms: number) => { readonly done: Promise<void>; readonly cancel: () => void };
};

const SYSTEM_CLOCK: StallClock = {
  now: () => Date.now(),
  sleep: (ms) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    return { done, cancel: () => clearTimeout(timer) };
  },
};

/**
 * Resolves true once `check` holds, false once `progress` said the same for `stall_ms`. Only a new
 * mark restarts the watch: work that keeps reaching new states is waited for however long it
 * takes, and a holder that repeats itself (the same poll answer, written again) still stalls.
 * `paths` only wake the watch early.
 */
export const untilStalled = async (
  check: () => Promise<boolean>,
  progress: () => Promise<string>,
  paths: readonly string[],
  stall_ms: number,
  clock: StallClock = SYSTEM_CLOCK,
): Promise<boolean> => {
  let seen = await progress();
  let deadline = clock.now() + stall_ms;
  const changes = watchPaths(paths);
  try {
    for (;;) {
      if (await check()) return true;
      const mark = await progress();
      if (mark !== seen) {
        seen = mark;
        deadline = clock.now() + stall_ms;
      }
      const left = deadline - clock.now();
      if (left <= 0) return false;
      const sleep = clock.sleep(left);
      await Promise.race([changes.next(), sleep.done]);
      sleep.cancel();
    }
  } finally {
    changes.close();
  }
};

// What only a recovery changes: who holds the thread (its lock generation, pid and turn) and
// whether the turn was claimed or ended. A poll that answers `running` again changes none of it.
export const recoveryMark = async (threadDir: string, turn: TurnId): Promise<string> => {
  const lock = await readLock(threadDir);
  const files = turnFiles(threadDir, turn);
  return JSON.stringify([
    lock?.generation,
    lock?.pid,
    lock?.turn_id,
    existsSync(files.claim),
    existsSync(files.result),
  ]);
};

// A relay turn's end is read by polling (drivers/omo.ts): a relay thread's stall bound adds as
// many polls as the driver waits for a session to show a turn, at the interval it polls at.
const RELAY_POLLS = 20;

export const relayAllowance = async (
  threadDir: string,
  env: Readonly<Record<string, string>>,
): Promise<number> =>
  (await readRecord(threadDir))?.device === undefined ? 0 : RELAY_POLLS * relayPollMs(env);

// A killed process may stay a zombie until its parent reaps it; it runs nothing then.
export const gone = async (pid: number): Promise<boolean> => {
  const ps = Bun.spawn(["ps", "-o", "stat=", "-p", String(pid)], {
    env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [stat, code] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
  return code !== 0 || stat.trim().startsWith("Z");
};
