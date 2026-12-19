import type { Params } from "../../device/client-types.ts";
import { compareTurnIds, isTurnId } from "../primitives/ids.ts";
import { workSequence } from "../process/writers.ts";
import { eventsFile } from "../events/events.ts";
import type { Settings } from "../env-secrets/env.ts";
import { observeWork, workPaths } from "../turn-runner/observe-work.ts";
import { shown, type ThreadEvent } from "../events/progress.ts";
import { threadPath } from "../thread-store/store.ts";
import { RESCAN_MS, systemWatching, watchPaths, type Changes } from "../disk/tail.ts";
import { locate } from "../thread-store/target.ts";
import { entryReader, type StoredEntry } from "../events/transcript.ts";
import { readTurns } from "../thread-store/turns.ts";
import type { Vocabulary } from "../events/vocabulary.ts";
import { holdWatch } from "../process/watchers.ts";
import { isOpen } from "../views/views.ts";

export type FollowOptions = {
  /** End the stream, after an `idle` event, once no runner holds the thread. */
  readonly until_idle?: boolean;
  /** Also yield the turns that had already ended when the stream was opened. */
  readonly replay?: boolean;
  /** Yield this turn and every later one from their start, however long ago they ended. */
  readonly from_turn?: string;
  /** Yield every event from this `seq` on. */
  readonly from_seq?: number;
  /** 2 yields the turn's lifecycle and the entity vocabulary instead of today's kinds (1). */
  readonly vocabulary?: Vocabulary;
};

/** A thread's event stream as its schema (`inputs.events`, ops/fields.ts) types it. */
export type EventsParams = Params<"events">;

/** One event of a followed thread, or a notice about following it (a dropped subscription). */
export type WatchLine =
  | { readonly name: string; readonly event: ThreadEvent }
  | { readonly name: string; readonly notice: string };

// Without a starting point a new subscriber sees only turns still open when it subscribed.
const startFilter = async (
  threadDir: string,
  options: FollowOptions,
): Promise<(event: StoredEntry) => boolean> => {
  const { from_seq, from_turn } = options;
  if (from_seq !== undefined) return (event) => event.seq >= from_seq;
  if (from_turn !== undefined) {
    if (!isTurnId(from_turn)) return (event) => event.turn_id >= from_turn;
    return (event) => compareTurnIds(event.turn_id, from_turn) >= 0;
  }
  if (options.replay === true) return () => true;
  const ended = new Set(
    (await readTurns(threadDir)).states
      .filter((state) => state.result !== undefined)
      .map((state) => state.request.turn_id),
  );
  return (event) => !ended.has(event.turn_id);
};

// The watch is armed before each read, so an event appended between the read and the wait still
// wakes the loop. A runner appends every event before it releases its lock, so once the lock is
// seen released one more read holds the whole thread.
type Follow = FollowOptions & { readonly signal?: AbortSignal };
type Cursor = { readonly kind: "cursor"; readonly seq: number };

const cursorOf = (
  events: readonly StoredEntry[],
  wanted: (event: StoredEntry) => boolean,
  from_seq?: number,
): number => {
  const first = events.find(wanted);
  if (first !== undefined) return first.seq - 1;
  return events.reduce((last, event) => Math.max(last, event.seq), (from_seq ?? 1) - 1);
};

export function followThread(
  settings: Settings,
  threadDir: string,
  options: Follow & { readonly cursor: true },
): AsyncGenerator<ThreadEvent | Cursor>;
export function followThread(
  settings: Settings,
  threadDir: string,
  options: Follow,
): AsyncGenerator<ThreadEvent>;
export async function* followThread(
  settings: Settings,
  threadDir: string,
  options: Follow & { readonly cursor?: boolean },
): AsyncGenerator<ThreadEvent | Cursor> {
  const read = entryReader(threadDir);
  const wanted = await startFilter(threadDir, options);
  let cursor = options.cursor === true;
  const pick = (events: readonly StoredEntry[]): ThreadEvent[] =>
    events.filter(wanted).flatMap((event) => shown(event, options.vocabulary) ?? []);
  // The fleet counts this stream as a watcher of the thread from its first wait for a change
  // until it ends; a stream that reads once and ends watched nothing and marks nothing.
  let release: (() => Promise<void>) | undefined;
  try {
    while (!options.signal?.aborted) {
      const changes = watchPaths([...workPaths(threadDir), eventsFile(threadDir)]);
      options.signal?.addEventListener("abort", changes.close);
      try {
        const { active, seq: observed } = await observeWork(settings, threadDir);
        const batch = await read();
        if (cursor) {
          cursor = false;
          yield { kind: "cursor", seq: cursorOf(batch, wanted, options.from_seq) };
        }
        yield* pick(batch);
        if (options.until_idle === true && !active) {
          if (workSequence(threadDir) !== observed) continue;
          yield { kind: "idle" };
          return;
        }
        release ??= await holdWatch(threadDir);
        await changes.next();
      } finally {
        options.signal?.removeEventListener("abort", changes.close);
        changes.close();
      }
    }
  } finally {
    await release?.();
  }
}

export type Poll = { readonly events: ThreadEvent[]; readonly seq: number };

/** Pin the selection and starting filter once; keep the log cursor across wake-ups. */
export const openPoll = async (settings: Settings, params: EventsParams) => {
  const { record } = await locate(settings, params.thread, params.all_scope);
  const threadDir = threadPath(settings.stateDir, record.thread);
  const read = entryReader(threadDir);
  const wanted = await startFilter(threadDir, params);
  let seq = Math.max(0, (params.from_seq ?? 1) - 1);
  return {
    paths: [...workPaths(threadDir), eventsFile(threadDir)],
    read: async () => {
      const events: ThreadEvent[] = [];
      for (;;) {
        const { states, active: workHeld, seq: observed } = await observeWork(settings, threadDir);
        for (const entry of await read()) {
          seq = Math.max(seq, entry.seq);
          const event = wanted(entry) ? shown(entry, params.vocabulary) : undefined;
          if (event !== undefined) events.push(event);
        }
        if (!workHeld) {
          if (workSequence(threadDir) !== observed) continue;
          if (params.until_idle === true) events.push({ kind: "idle" });
        }
        return { events, seq, active: states.some(isOpen) };
      }
    },
  };
};

/** Arm the whole set before reading. Its one cancellable rescan also owns the deadline. */
export const waitForPoll = async <T>(
  paths: readonly string[],
  wait_ms: number,
  scan: () => Promise<{ readonly value: T; readonly ready: boolean }>,
): Promise<T> => {
  if (wait_ms === 0) return (await scan()).value;
  const deadline = systemWatching.now() + wait_ms;
  const unique = [...new Set(paths)];
  for (;;) {
    const opened: { readonly close: () => void }[] = [];
    let changes: Changes;
    try {
      changes = watchPaths(unique, RESCAN_MS, {
        ...systemWatching,
        after: (ms, signal) =>
          systemWatching.after(Math.min(ms, deadline - systemWatching.now()), signal),
        watch: (path, wake) => {
          const watcher = systemWatching.watch(path, wake);
          opened.push(watcher);
          return watcher;
        },
      });
    } catch (error) {
      // A later path can disappear while the set is being armed, before we have a Changes to close.
      for (const watcher of opened) watcher.close();
      throw error;
    }
    try {
      const { value, ready } = await scan();
      if (ready || systemWatching.now() >= deadline) return value;
      await changes.next();
    } finally {
      changes.close();
    }
  }
};

/** A legacy single poll waits through idle unless requested as an event. */
export const pollThread = async (
  settings: Settings,
  params: EventsParams,
  wait_ms: number,
): Promise<Poll> => {
  const source = await openPoll(settings, params);
  return waitForPoll(source.paths, wait_ms, async () => {
    const { events, seq } = await source.read();
    return { value: { events, seq }, ready: events.length > 0 };
  });
};

/**
 * The `seq` a stream opened with `params` starts after: following from the next one yields what
 * the stream would, so a subscription cut before its first event resumes where it began.
 */
export const startSeq = async (settings: Settings, params: EventsParams): Promise<number> => {
  const { record } = await locate(settings, params.thread, params.all_scope);
  const threadDir = threadPath(settings.stateDir, record.thread);
  const wanted = await startFilter(threadDir, params);
  const events = await entryReader(threadDir)();
  return cursorOf(events, wanted, params.from_seq);
};
