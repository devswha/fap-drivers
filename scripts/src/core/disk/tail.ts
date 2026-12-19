import { existsSync, watch } from "node:fs";
import { systemClock, type Clock } from "../primitives/clock.ts";
import { hostSetting } from "../primitives/host-names.ts";

// A folder or file watch reports a change on most platforms but not all of them, so a slow
// rescan covers the rest.
export const RESCAN_MS = 5_000;

// A path the system had no watch left for (EMFILE, ENOSPC: every inotify instance or watch of the
// user taken) is followed by the rescan alone, so the rescan comes sooner while one is missing (code-yeongyu/fap-drivers#5).
export const UNWATCHED_RESCAN_MS = 1_000;

const exhausted = (error: unknown): boolean =>
  error instanceof Error && "code" in error && (error.code === "EMFILE" || error.code === "ENOSPC");

/**
 * A runner's rescan interval: RESCAN_MS unless its environment's FAP_DRIVERS_RESCAN_MS sets
 * another, which a test raises past its own watchdog so only a watch can wake the runner.
 */
export const rescanOf = (env: Readonly<Record<string, string | undefined>>): number => {
  const set = Number(hostSetting(env, "FAP_DRIVERS_RESCAN_MS") ?? Number.NaN);
  return Number.isFinite(set) && set > 0 ? set : RESCAN_MS;
};

/**
 * What a watch stands on: the system's change notices and clock, or a test's (a watch that drops
 * every change, a clock the test moves). `watch` calls `onChange` on each change it reports, and on
 * its failure.
 */
export type Watching = Clock & {
  readonly watch: (path: string, onChange: () => void) => { readonly close: () => void };
};

export const systemWatching: Watching = {
  ...systemClock,
  watch: (path, onChange) => {
    const watcher = watch(path, onChange);
    watcher.on("error", onChange);
    return watcher;
  },
};

export type Changes = {
  /** Resolves on the next change, after the rescan interval, or once `close` is called. */
  readonly next: () => Promise<void>;
  /** Reports a change seen by another source. */
  readonly poke: () => void;
  readonly close: () => void;
};

/**
 * Watches `paths` (those that exist) until closed; the watch is armed before the caller reads.
 * `rescan_ms` is how long `next` waits when nothing reports a change, and at most
 * UNWATCHED_RESCAN_MS while a path has no watch.
 */
export const watchPaths = (
  paths: readonly string[],
  rescan_ms = RESCAN_MS,
  watching: Watching = systemWatching,
): Changes => {
  const pending = new Set<() => void>();
  const wake = (): void => {
    for (const done of pending) done();
  };
  let dirty = false;
  let closed = false;
  const poke = (): void => {
    dirty = true;
    wake();
  };
  let unwatched = false;
  const watchers: ReturnType<Watching["watch"]>[] = [];
  const close = (failures: unknown[] = []): void => {
    if (closed) return;
    closed = true;
    wake();
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Watch teardown failed");
  };
  for (const path of paths) {
    if (!existsSync(path)) continue;
    try {
      watchers.push(watching.watch(path, poke));
    } catch (error) {
      if (!exhausted(error)) close([error]);
      unwatched = true;
    }
  }
  const wait_ms = unwatched ? Math.min(rescan_ms, UNWATCHED_RESCAN_MS) : rescan_ms;
  return {
    poke,
    next: () => {
      if (dirty || closed) {
        dirty = false;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        // Settled once, by a change or by the rescan; a rescan that comes after a later next() was
        // armed leaves that one's wake-up in place.
        const rescan = new AbortController();
        const done = (): void => {
          if (rescan.signal.aborted) return;
          rescan.abort();
          pending.delete(done);
          dirty = false;
          resolve();
        };
        pending.add(done);
        void watching.after(wait_ms, rescan.signal).then(done);
      });
    },
    close: () => close(),
  };
};

const NEWLINE = 0x0a;

/** Reads complete lines appended to a file since the last call. */
export const lineReader = (path: string) => {
  let offset = 0;
  const decoder = new TextDecoder();
  return async (eof = false): Promise<string[]> => {
    const file = Bun.file(path);
    if (!(await file.exists())) return [];
    const bytes = new Uint8Array(await file.slice(offset).arrayBuffer());
    // EOF terminates the final line of a CLI document even without a trailing newline.
    if (eof && bytes.length && bytes.at(-1) !== NEWLINE) {
      offset += bytes.length;
      return decoder.decode(bytes).split("\n");
    }
    const end = bytes.lastIndexOf(NEWLINE);
    if (end === -1) return [];
    offset += end + 1;
    return decoder.decode(bytes.subarray(0, end)).split("\n");
  };
};

export type Tail = {
  readonly lines: AsyncIterable<string>;
  /** Resolves once every line the writer left before `until` resolved has been read. */
  readonly drained: Promise<void>;
};

// The writer appends to the file itself, so nothing is lost when the reader is slow or dies.
// Each line is passed to `onLine` the moment it is read, whether or not anyone iterates.
export const tailFile = (
  path: string,
  until: Promise<unknown>,
  onLine: (line: string) => void,
): Tail & { readonly poke: () => void } => {
  const queue: string[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  const read = lineReader(path);
  const changes = watchPaths([path]);
  let stopped = false;
  void until.then(
    () => {
      stopped = true;
      changes.close();
    },
    () => {
      stopped = true;
      changes.close();
    },
  );
  const pump = async (): Promise<void> => {
    try {
      for (;;) {
        const finalPass = stopped;
        for (const line of await read(finalPass)) {
          onLine(line);
          queue.push(line);
          wake?.();
        }
        if (finalPass) return;
        await changes.next();
      }
    } finally {
      changes.close();
      ended = true;
      wake?.();
    }
  };
  const drained = pump();
  async function* lines(): AsyncGenerator<string> {
    for (;;) {
      const line = queue.shift();
      if (line !== undefined) {
        yield line;
        continue;
      }
      if (ended) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
  }
  return { lines: lines(), drained, poke: changes.poke };
};
