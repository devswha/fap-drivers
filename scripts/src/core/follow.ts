import type { Params } from "../device/client-types.ts";
import { workSequence } from "./writers.ts";
import { eventsFile } from "./events.ts";
import type { Settings } from "./env.ts";
import { observeWork, workPaths } from "./launch.ts";
import { shown, type ThreadEvent } from "./progress.ts";
import { threadPath } from "./store.ts";
import { watchPaths } from "./tail.ts";
import { locate } from "./target.ts";
import { entryReader, type StoredEntry } from "./transcript.ts";
import { readTurns } from "./turns.ts";
import type { Vocabulary } from "./vocabulary.ts";
import { holdWatch } from "./watchers.ts";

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
  if (from_turn !== undefined) return (event) => event.turn_id >= from_turn;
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

/**
 * One short read of a thread for a reach that prints only when its command exits (`hc run`,
 * `hc exec`): it returns at its first new events, or with none after `wait_ms`, together with
 * the last `seq` it read, from which the next read goes on.
 */
export const pollThread = async (
  settings: Settings,
  params: EventsParams,
  wait_ms: number,
): Promise<Poll> => {
  const { record } = await locate(settings, params.thread, params.all_scope);
  const threadDir = threadPath(settings.stateDir, record.thread);
  const read = entryReader(threadDir);
  const wanted = await startFilter(threadDir, params);
  const deadline = Date.now() + wait_ms;
  let seq = (params.from_seq ?? 1) - 1;
  const events: ThreadEvent[] = [];
  const take = (stored: readonly StoredEntry[]): void => {
    for (const event of stored) seq = Math.max(seq, event.seq);
    events.push(...stored.filter(wanted).flatMap((event) => shown(event, params.vocabulary) ?? []));
  };
  for (;;) {
    const changes = watchPaths([...workPaths(threadDir), eventsFile(threadDir)]);
    try {
      const { active, seq: observed } = await observeWork(settings, threadDir);
      take(await read());
      if (params.until_idle === true && !active) {
        if (workSequence(threadDir) !== observed) continue;
        return { events: [...events, { kind: "idle" }], seq };
      }
      const left = deadline - Date.now();
      if (events.length > 0 || left <= 0) return { events, seq };
      await Promise.race([changes.next(), Bun.sleep(left)]);
    } finally {
      changes.close();
    }
  }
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
