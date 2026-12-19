import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { deviceEvents, pointerLines } from "../device/streams.ts";
import { routeOf } from "../device/route.ts";
import { eventsFile, type StoredEvent } from "./events.ts";
import type { Settings } from "./env.ts";
import { shown, type ThreadEvent } from "./progress.ts";
import { loadRecords, threadPath } from "./store.ts";
import { watchPaths } from "./tail.ts";
import { locate } from "./target.ts";
import { eventReader } from "./transcript.ts";
import { readTurns } from "./turns.ts";

export type FollowOptions = {
  /** End the stream, after an `idle` event, once no runner holds the thread. */
  readonly until_idle?: boolean;
  /** Also yield the turns that had already ended when the stream was opened. */
  readonly replay?: boolean;
  /** Yield this turn and every later one from their start, however long ago they ended. */
  readonly from_turn?: string;
  /** Yield every event from this `seq` on. */
  readonly from_seq?: number;
};

export type EventsParams = FollowOptions & {
  readonly thread: string;
  readonly all_scope?: boolean;
};

/** One event of a followed thread, or a notice about following it (a dropped subscription). */
export type WatchLine =
  | { readonly name: string; readonly event: ThreadEvent }
  | { readonly name: string; readonly notice: string };

// Without a starting point a new subscriber sees only turns still open when it subscribed.
const startFilter = async (
  threadDir: string,
  options: FollowOptions,
): Promise<(event: StoredEvent) => boolean> => {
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
export async function* followThread(
  threadDir: string,
  options: FollowOptions = {},
): AsyncGenerator<ThreadEvent> {
  const read = eventReader(threadDir);
  const wanted = await startFilter(threadDir, options);
  const pick = (events: readonly StoredEvent[]): ThreadEvent[] =>
    events.filter(wanted).flatMap((event) => shown(event) ?? []);
  for (;;) {
    const changes = watchPaths([threadDir, join(threadDir, "turns"), eventsFile(threadDir)]);
    try {
      yield* pick(await read());
      if (options.until_idle === true && !(await readTurns(threadDir)).live) {
        yield* pick(await read());
        yield { kind: "idle" };
        return;
      }
      await changes.next();
    } finally {
      changes.close();
    }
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
  const read = eventReader(threadDir);
  const wanted = await startFilter(threadDir, params);
  const deadline = Date.now() + wait_ms;
  let seq = (params.from_seq ?? 1) - 1;
  const events: ThreadEvent[] = [];
  const take = (stored: readonly StoredEvent[]): void => {
    for (const event of stored) seq = Math.max(seq, event.seq);
    events.push(...stored.filter(wanted).flatMap((event) => shown(event) ?? []));
  };
  for (;;) {
    const changes = watchPaths([threadDir, join(threadDir, "turns"), eventsFile(threadDir)]);
    try {
      take(await read());
      if (params.until_idle === true && !(await readTurns(threadDir)).live) {
        take(await read());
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
  const events = await eventReader(threadDir)();
  const first = events.find(wanted);
  if (first !== undefined) return first.seq - 1;
  return events.reduce((last, event) => Math.max(last, event.seq), (params.from_seq ?? 1) - 1);
};

export async function* followEvents(
  settings: Settings,
  params: EventsParams,
): AsyncGenerator<ThreadEvent> {
  const route = await routeOf(settings, params.thread, params.all_scope);
  if (route !== undefined) {
    yield* deviceEvents(settings, route, params);
    return;
  }
  const { record } = await locate(settings, params.thread, params.all_scope);
  yield* followThread(threadPath(settings.stateDir, record.thread), params);
}

/**
 * The device threads of `watch --all`: one subscription through the reach per device pointer in
 * state `open`, for that pointer's whole life, lines named `<device>/<name>`. `events()` on a
 * device thread goes through the same reach (`deviceEvents`).
 */
export const devicePointerStreams = (
  settings: Settings,
  signal: AbortSignal,
): AsyncIterable<WatchLine> => pointerLines(settings, signal);

// Every thread of the state folder, including threads created while watching (shown from their
// first event), merged into one stream that ends when `signal` aborts, after every device
// subscription it started has ended.
export async function* watchAll(
  settings: Settings,
  signal: AbortSignal = new AbortController().signal,
): AsyncGenerator<WatchLine> {
  const root = join(settings.stateDir, "threads");
  await mkdir(root, { recursive: true });
  const changes = watchPaths([root]);
  // Stopping, by the caller's signal or by the reader leaving, closes the folder watch and every
  // device subscription.
  const stop = new AbortController();
  const abort = (): void => {
    stop.abort();
  };
  signal.addEventListener("abort", abort);
  stop.signal.addEventListener("abort", () => {
    changes.close();
  });
  const lines: WatchLine[] = [];
  const followed = new Set<string>();
  let failure: unknown;
  const pump = async (stream: AsyncIterable<WatchLine>): Promise<void> => {
    try {
      for await (const line of stream) {
        lines.push(line);
        changes.poke();
      }
    } catch (error) {
      failure ??= error;
      changes.poke();
    }
  };
  async function* named(name: string, events: AsyncIterable<ThreadEvent>) {
    for await (const event of events) yield { name, event };
  }
  const discover = async (replay: boolean): Promise<void> => {
    for (const record of await loadRecords(settings.stateDir)) {
      if (followed.has(record.thread)) continue;
      followed.add(record.thread);
      const dir = threadPath(settings.stateDir, record.thread);
      void pump(named(record.name, followThread(dir, { replay })));
    }
  };
  try {
    await discover(false);
    const devices = pump(devicePointerStreams(settings, stop.signal));
    try {
      while (!stop.signal.aborted) {
        yield* lines.splice(0);
        if (failure !== undefined) throw failure;
        await changes.next();
        if (!stop.signal.aborted) await discover(true);
      }
    } finally {
      stop.abort();
      await devices;
    }
  } finally {
    signal.removeEventListener("abort", abort);
    changes.close();
  }
}
