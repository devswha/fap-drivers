import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { systemClock, type Clock } from "../core/primitives/clock.ts";
import { hasCode } from "../core/disk/files.ts";
import { identify, processStart, type Liveness } from "../core/process/lock.ts";
import { processLiveness } from "../core/process/process-identity.ts";
import { systemWatching, watchPaths, type Watching } from "../core/disk/tail.ts";

// Every change of a pointer record, and its removal, holds this lock: an answer that started
// before a close can then never write the record back once the close removed it. A lock whose
// holder died is taken over. A link record's update takes one the same way (link/record.ts).
// The locks live in a folder of their own: a watch on the pointer folder (`watch --all`) sees a
// pointer change, never a lock taken or given back.
// This process's start time, looked up once: every lock it takes names it.
let started: Promise<string | undefined> | undefined;
const ownStart = (): Promise<string | undefined> => (started ??= processStart(process.pid));

/** Grace window before a lock directory with no readable `pid` owner file is reclaimed as crashed. */
export const EMPTY_LOCK_GRACE_MS = 2_000;

export type LockOptions = {
  readonly clock?: Clock;
  readonly watching?: Watching;
  readonly liveness?: Liveness;
  readonly signal?: AbortSignal;
};

const throwIfAborted = (signal: AbortSignal | undefined): void => {
  if (signal?.aborted !== true) return;
  throw signal.reason instanceof Error ? signal.reason : new Error("Lock acquisition aborted");
};

const locksDir = (stateDir: string): string => join(stateDir, "remotes", "locks");

export const takePointerLock = async (stateDir: string, id: string, options?: LockOptions) => {
  await mkdir(locksDir(stateDir), { recursive: true });
  return takeLock(locksDir(stateDir), id, options);
};

/** Takes the lock `id` in the existing folder `locks`, once its holder gives it back or died. */
export const takeLock = async (locks: string, id: string, options: LockOptions = {}) => {
  const clock = options.clock ?? options.watching ?? systemClock;
  const watching: Watching =
    options.watching ??
    (options.clock === undefined ? systemWatching : { ...systemWatching, ...options.clock });
  const liveness = options.liveness ?? processLiveness;
  throwIfAborted(options.signal);

  const lock = join(locks, id);
  const changes = watchPaths([locks], 50, watching);
  const onAbort = (): void => {
    changes.close();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  // First timestamp (in `clock`'s timeline) and inode when the lock directory lacked a valid owner pid.
  let emptySince: number | undefined;
  let emptyIno: number | undefined;
  try {
    for (;;) {
      throwIfAborted(options.signal);
      try {
        await mkdir(lock);
        break;
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
      // The holder is named by pid and start time, so a pid used again by another process never
      // keeps a lock its first owner left behind; a lock from before start times names a pid only.
      const [pid = "", started_at] = (
        await readFile(join(lock, "pid"), "utf8").catch(() => "")
      ).split("\n");
      const holder = Number(pid);
      if (holder > 0 && Number.isInteger(holder)) {
        emptySince = undefined;
        emptyIno = undefined;
        const gone =
          (await identify(holder, started_at === "" ? undefined : started_at, liveness)) === "gone";
        if (gone) {
          await rm(lock, { recursive: true, force: true });
          continue;
        }
      } else {
        // An empty lock directory belongs either to a live contender still renaming `pid` into
        // place, or to one that crashed between `mkdir(lock)` and writing `pid`.
        const info = await stat(lock).catch(() => undefined);
        if (info === undefined) {
          emptySince = undefined;
          emptyIno = undefined;
          continue;
        }
        const now = clock.now();
        if (emptyIno !== info.ino || emptySince === undefined) {
          emptyIno = info.ino;
          emptySince = info.mtimeMs <= now ? info.mtimeMs : now;
        }
        if (now - emptySince >= EMPTY_LOCK_GRACE_MS) {
          await rm(lock, { recursive: true, force: true });
          emptySince = undefined;
          emptyIno = undefined;
          continue;
        }
      }
      await changes.next();
    }
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    changes.close();
  }

  const pidPath = join(lock, "pid");
  const draft = join(lock, `.pid.${process.pid}.tmp`);
  try {
    await writeFile(draft, [String(process.pid), (await ownStart()) ?? ""].join("\n"));
    await rename(draft, pidPath);
  } catch (error) {
    await rm(lock, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return () => rm(lock, { recursive: true, force: true });
};

export const withPointerLock = async <T>(stateDir: string, id: string, run: () => Promise<T>) => {
  const release = await takePointerLock(stateDir, id);
  try {
    return await run();
  } finally {
    await release();
  }
};

// A refresh changes an existing record only, so it creates no folder above its lock: with the
// pointers' folder gone there is nothing to change, and nothing is brought back.
export const withExistingLock = async (stateDir: string, id: string, run: () => Promise<void>) => {
  try {
    await mkdir(locksDir(stateDir));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    if (!hasCode(error, "EEXIST")) throw error;
  }
  const release = await takeLock(locksDir(stateDir), id);
  try {
    return await run();
  } finally {
    await release();
  }
};
