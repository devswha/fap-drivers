import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Settings } from "../core/env.ts";
import { followThread, type EventsParams, type WatchLine } from "../core/follow.ts";
import type { ThreadEvent } from "../core/progress.ts";
import { LOCAL } from "../device/reach.ts";
import { linkTo } from "./link.ts";
import { watchPaths } from "../core/tail.ts";
import { loadRecords, threadPath } from "../core/store.ts";
import { pointerLines } from "../device/streams.ts";

export async function* followEvents(
  settings: Settings,
  params: EventsParams,
): AsyncGenerator<ThreadEvent> {
  for await (const event of linkTo(settings, LOCAL).subscribe(params)) {
    if (event.kind !== "cursor") yield event;
  }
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
      void pump(named(record.name, followThread(settings, dir, { replay, signal: stop.signal })));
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
