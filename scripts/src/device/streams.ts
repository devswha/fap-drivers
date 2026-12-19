import { mkdir } from "node:fs/promises";
import type { Settings } from "../core/env.ts";
import { parseLine } from "../core/events.ts";
import type { FollowOptions, WatchLine } from "../core/follow.ts";
import { shown, type ThreadEvent } from "../core/progress.ts";
import { ERROR_CODES, Refusal } from "../core/result.ts";
import { RESCAN_MS, watchPaths } from "../core/tail.ts";
import { parseEvent } from "../core/transcript.ts";
import { isReachPointer, loadPointers, remotesDir, type Pointer } from "./pointers.ts";
import { asNumber, isSystemError } from "../core/files.ts";
import { quote, runOn, streamFrom, transportOf } from "./reach.ts";
import { REMOTE_CLI, TOOL_PATH, unavailable } from "./remote.ts";
import type { Route } from "./route.ts";

// Where the device's events stand: every event after this `seq` is still to come.
type Cursor = { readonly kind: "cursor"; readonly seq: number };
type Delivered = ThreadEvent | Cursor;

const deliveredOf = (line: string): Delivered | undefined => {
  const json = parseLine(line);
  if (json?.["kind"] === "idle") return { kind: "idle" };
  const seq = asNumber(json?.["seq"]);
  if (json?.["kind"] === "cursor" && seq !== undefined) return { kind: "cursor", seq };
  const stored = parseEvent(line);
  return stored === undefined ? undefined : shown(stored);
};

const flagsOf = (options: FollowOptions): string[] => [
  ...(options.replay === true ? ["--replay"] : []),
  ...(options.until_idle === true ? ["--until-idle"] : []),
  ...(options.from_seq === undefined ? [] : ["--from-seq", String(options.from_seq)]),
  ...(options.from_turn === undefined ? [] : ["--from-turn", quote(options.from_turn)]),
];

// The device's CLI says why it stopped on stderr as `<code>: <message>`; that refusal is the
// one handed on, and anything else is a device that did not answer.
const failure = (device: string, stderr: string, stdout: string): Refusal => {
  const match = /^([a-z_]+): (.*)$/m.exec(stderr);
  const code = ERROR_CODES.find((known) => known === match?.[1]);
  if (code !== undefined) return new Refusal(code, match?.[2] ?? code, { details: { device } });
  return unavailable(device, `${stdout}${stderr}`);
};

// herdr-core prints what a command wrote only once it has exited, so over it a subscription is a
// chain of short reads (`cli.ts poll`): each ends at its first new events, or with none after
// POLL_WAIT_MS, and the next starts after the last `seq` the device read. The first read answers
// at once, so the subscription knows where it stands before any event arrives.
const POLL_WAIT_MS = 60_000;
const POLL_TIMEOUT_S = 120;

async function* polled(
  settings: Settings,
  route: Route,
  options: FollowOptions,
  signal?: AbortSignal,
): AsyncGenerator<Delivered> {
  const stopped = (): boolean => signal?.aborted === true;
  let next = options;
  let wait = 0;
  while (!stopped()) {
    const flags = [...flagsOf(next), "--wait-ms", String(wait)].join(" ");
    wait = POLL_WAIT_MS;
    const output = await runOn(settings, {
      device: route.device,
      script: `${TOOL_PATH}; exec bun ${REMOTE_CLI} poll ${quote(route.thread)} ${flags}`,
      timeout_s: POLL_TIMEOUT_S,
      ...(signal === undefined ? {} : { signal }),
    });
    if (stopped()) return;
    if (output.exit_code !== 0) throw failure(route.device, output.stderr, output.stdout);
    let seq: number | undefined;
    for (const text of output.stdout.split("\n")) {
      const delivered = deliveredOf(text);
      if (delivered === undefined) continue;
      if (delivered.kind === "cursor") seq = delivered.seq;
      yield delivered;
      if (delivered.kind === "idle") return;
    }
    if (seq === undefined) throw unavailable(route.device, `${output.stdout}${output.stderr}`);
    next = { ...(options.until_idle === true ? { until_idle: true } : {}), from_seq: seq + 1 };
  }
}

// A device thread's events and, before them, the `seq` they start after.
async function* subscribed(
  settings: Settings,
  route: Route,
  options: FollowOptions,
  signal?: AbortSignal,
): AsyncGenerator<Delivered> {
  if (transportOf(settings) === "hc") {
    yield* polled(settings, route, options, signal);
    return;
  }
  const flags = [...flagsOf(options), "--cursor"].join(" ");
  const line = `${TOOL_PATH}; exec bun ${REMOTE_CLI} events ${quote(route.thread)} ${flags}`;
  const stream = streamFrom(settings, route.device, line);
  const stop = (): void => {
    void stream.stop();
  };
  signal?.addEventListener("abort", stop);
  try {
    for await (const text of stream.lines) {
      const delivered = deliveredOf(text);
      if (delivered !== undefined) yield delivered;
    }
    const output = await stream.exited;
    if (output.exit_code !== 0 && signal?.aborted !== true) {
      throw failure(route.device, output.stderr, output.stdout);
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    await stream.stop();
  }
}

/**
 * A device thread's events, read from `cli.ts events` running on that device through the reach.
 * The reach ends when the iteration ends or `signal` aborts, whichever comes first.
 */
export async function* deviceEvents(
  settings: Settings,
  route: Route,
  options: FollowOptions,
  signal?: AbortSignal,
): AsyncGenerator<ThreadEvent> {
  for await (const delivered of subscribed(settings, route, options, signal)) {
    if (delivered.kind !== "cursor") yield delivered;
  }
}

// A dropped subscription is redialled on the next pointer change or rescan. The rescan is slow by
// default so a device that stays down is not redialled in a loop; the variable sets another
// interval, which a test lowers so it need not wait the default out.
const RESCAN_ENV = "OMO_HARNESS_POINTER_RESCAN_MS";

const rescanMs = (settings: Settings): number => {
  const set = Number(settings.env[RESCAN_ENV] ?? Number.NaN);
  return Number.isFinite(set) && set > 0 ? set : RESCAN_MS;
};

type Subscription = { readonly abort: AbortController; readonly ended: Promise<void> };

/**
 * Every open device pointer followed for as long as it stays open: a subscription starts for a
 * pointer created later, starts again (from the `seq` it had reached, which the device tells it
 * before any event) when the reach drops it, and ends
 * when its pointer is removed or gone. A restart waits for the next pointer change or rescan, so
 * a device that stays down is not redialled in a loop.
 */
export async function* pointerLines(
  settings: Settings,
  signal: AbortSignal,
): AsyncGenerator<WatchLine> {
  const dir = remotesDir(settings.stateDir);
  await mkdir(dir, { recursive: true });
  const changes = watchPaths([dir], rescanMs(settings));
  const close = (): void => {
    changes.close();
  };
  signal.addEventListener("abort", close);
  const subscriptions = new Map<string, Subscription>();
  const running = new Set<string>();
  const lastSeq = new Map<string, number>();
  const lines: WatchLine[] = [];
  // A subscription dropped with a notice wakes the loop to show it; that wake is not the change
  // its redial waits for, or a reach that keeps failing would be redialled in a loop.
  const held = new Set<string>();
  let defect: unknown;
  const follow = async (
    pointer: Pointer,
    route: Route,
    options: FollowOptions,
    abort: AbortController,
  ) => {
    const name = `${pointer.device}/${pointer.name}`;
    try {
      for await (const event of subscribed(settings, route, options, abort.signal)) {
        if ("seq" in event) lastSeq.set(pointer.id, event.seq);
        if (event.kind === "cursor") continue;
        lines.push({ name, event });
        changes.poke();
      }
    } catch (error) {
      // A refusal is the reach saying it stopped, and a system error is this machine failing to
      // start or keep the reach for now: either drops only this subscription, redialled like a
      // dropped reach. Anything else is a defect here and ends the watch instead of vanishing.
      if (isSystemError(error)) {
        held.add(pointer.id);
        lines.push({
          name,
          notice: `subscription dropped, redialled on the next change: ${error.message}`,
        });
        changes.poke();
      } else if (!(error instanceof Refusal)) {
        defect ??= error;
        changes.poke();
      }
    } finally {
      running.delete(pointer.id);
    }
  };
  const start = (pointer: Pointer, thread: string, options: FollowOptions): void => {
    const abort = new AbortController();
    running.add(pointer.id);
    const ended = follow(pointer, { device: pointer.device, thread, pointer }, options, abort);
    subscriptions.set(pointer.id, { abort, ended });
  };
  const sync = async (later: boolean): Promise<void> => {
    const open = new Set<string>();
    for (const pointer of await loadPointers(settings.stateDir)) {
      // An omo thread of the caller's thread tools has no event stream here: its caller is woken
      // by a monitor on the thread itself.
      if (!isReachPointer(pointer)) continue;
      if (pointer.state !== "open" || pointer.thread === undefined) continue;
      open.add(pointer.id);
      if (running.has(pointer.id) || held.delete(pointer.id)) continue;
      const seq = lastSeq.get(pointer.id);
      const fresh = !subscriptions.has(pointer.id) && later;
      const options = seq === undefined ? (fresh ? { replay: true } : {}) : { from_seq: seq + 1 };
      start(pointer, pointer.thread, options);
    }
    for (const [id, subscription] of subscriptions) {
      if (open.has(id)) continue;
      held.delete(id);
      subscription.abort.abort();
      subscriptions.delete(id);
    }
  };
  try {
    await sync(false);
    while (!signal.aborted) {
      yield* lines.splice(0);
      if (defect !== undefined) throw defect;
      await changes.next();
      if (!signal.aborted) await sync(true);
    }
  } finally {
    signal.removeEventListener("abort", close);
    changes.close();
    for (const subscription of subscriptions.values()) subscription.abort.abort();
    await Promise.all([...subscriptions.values()].map((subscription) => subscription.ended));
  }
}
