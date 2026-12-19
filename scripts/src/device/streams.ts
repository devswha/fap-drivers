import { reachOf, resolveMachine } from "./machines.ts";
import { callerQuiet } from "./caller-writers.ts";
import { mkdir } from "node:fs/promises";
import type { Settings } from "../core/env.ts";
import { linkTo } from "../link/link.ts";
import { selectionOf } from "./subscription.ts";
import { ledgerPath } from "../core/writer-ledger.ts";
import type { FollowOptions, WatchLine } from "../core/follow.ts";
import type { ThreadEvent } from "../core/progress.ts";
import { Refusal } from "../core/result.ts";
import { RESCAN_MS, watchPaths } from "../core/tail.ts";
import { isReachPointer, loadPointers, pointerDir, remotesDir, type Pointer } from "./pointers.ts";
import { isSystemError } from "../core/files.ts";
import type { Route } from "./route.ts";

const subscribeOn = (
  settings: Settings,
  route: Route,
  options: FollowOptions,
  signal?: AbortSignal,
) =>
  linkTo(settings, route.device).subscribe({
    ...options,
    thread: route.thread,
    ...selectionOf(route),
    ...(signal && { signal }),
  });

/**
 * A device thread's events, read from `cli.ts events` running on that device through the reach.
 * The reach ends when the iteration ends or `signal` aborts, whichever comes first.
 */
// A host that predates a vocabulary would answer today's stream for it without a word (its
// command line ignores a flag it does not know), so the vocabulary is checked against its hello.
const requireVocabulary = async (settings: Settings, route: Route, options: FollowOptions) => {
  if (options.vocabulary === undefined || options.vocabulary === 1) return;
  const hello = await linkTo(settings, route.device).hello();
  const served = "legacy" in hello ? [] : (hello.vocabularies ?? []);
  if (served.includes(options.vocabulary)) return;
  throw new Refusal(
    "unsupported",
    `The skill on ${route.device} does not serve event vocabulary ${options.vocabulary}.`,
    {
      next_action: "Update the skill on both machines with device(name).install().",
      details: { device: route.device, reason: "vocabulary_unsupported" },
    },
  );
};

export async function* deviceEvents(
  settings: Settings,
  route: Route,
  options: FollowOptions,
  signal?: AbortSignal,
): AsyncGenerator<ThreadEvent> {
  await requireVocabulary(settings, route, options);
  let next = options;
  for (;;) {
    const before =
      options.until_idle === true ? await callerQuiet(settings.stateDir, signal) : undefined;
    let retry = false;
    for await (const delivered of subscribeOn(settings, route, next, signal)) {
      if (delivered.kind === "cursor" || "seq" in delivered)
        next = { ...options, from_seq: delivered.seq + 1 };
      if (
        delivered.kind === "idle" &&
        before !== undefined &&
        before !== (await callerQuiet(settings.stateDir, signal))
      ) {
        retry = true;
        break;
      }
      if (delivered.kind !== "cursor") yield delivered;
    }
    if (!retry || signal?.aborted) return;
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

// A subscription cut before its start arrived ends with cursor_unknown on every route
// (link/redial.ts `resumeAfter`) and is redialled from where the thread stands then, which can
// pass over turns that began and ended in between, so the watch says so instead of going on as
// if nothing was missed.
const startLost = (error: unknown): error is Refusal =>
  error instanceof Refusal && error.body.details?.["reason"] === "cursor_unknown";

const noticeOf = (error: Error): string =>
  startLost(error)
    ? `subscription dropped before its start was known, events in between may be missing; redialled on the next change: ${error.message}`
    : `subscription dropped, redialled on the next change: ${error.message}`;

// Where a pointer's device is reached now, or the refusal of a name that resolves to no reach this
// watch can follow: two relay devices share it, its host could not be asked what it is, or the
// relay alone reaches it.
const reachNow = async (
  settings: Settings,
  device: string,
  signal: AbortSignal,
): Promise<string | Refusal> => {
  try {
    return reachOf(await resolveMachine(settings, device, signal));
  } catch (error) {
    if (error instanceof Refusal) return error;
    throw error;
  }
};

/**
 * Every open device pointer followed for as long as it stays open: a subscription starts for a
 * pointer created later, starts again (from the `seq` it had reached, which the device tells it
 * before any event, or, before any, from the start it was first asked for) when the reach drops
 * it, and ends when its pointer is removed or gone. A restart waits for the next pointer change
 * or rescan, so a device that stays down is not redialled in a loop.
 */
export async function* pointerLines(
  settings: Settings,
  signal: AbortSignal,
): AsyncGenerator<WatchLine> {
  const dir = remotesDir(settings.stateDir);
  await mkdir(dir, { recursive: true });
  const changes = watchPaths(
    [dir, settings.stateDir, ledgerPath(pointerDir(settings.stateDir, "watch"))],
    rescanMs(settings),
  );
  const close = (): void => {
    changes.close();
  };
  signal.addEventListener("abort", close);
  const subscriptions = new Map<string, Subscription>();
  const running = new Set<string>();
  const lastSeq = new Map<string, number>();
  // The start each pointer was first followed from: where its thread stood when the watch began,
  // or, for a pointer that appeared later, its first turn.
  const starts = new Map<string, FollowOptions>();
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
    const dropped = (notice: string): void => {
      held.add(pointer.id);
      lines.push({ name, notice });
      changes.poke();
    };
    try {
      // A name that resolves to no reach is held with a notice, as a dropped reach is: it neither
      // leaves the watch without a word nor is resolved again before the next change.
      const device = await reachNow(settings, route.device, abort.signal);
      if (device instanceof Refusal) {
        if (!abort.signal.aborted)
          dropped(
            `${route.device} could not be resolved, followed again on the next change: ${device.message}`,
          );
        return;
      }
      const current = { ...route, device, byId: true };
      for await (const event of subscribeOn(settings, current, options, abort.signal)) {
        if ("seq" in event) lastSeq.set(pointer.id, event.seq);
        if (event.kind === "cursor") continue;
        lines.push({ name, event });
        changes.poke();
      }
    } catch (error) {
      // A refusal is the reach saying it stopped, and a system error is this machine failing to
      // start or keep the reach for now: either drops only this subscription, redialled like a
      // dropped reach. Anything else is a defect here and ends the watch instead of vanishing.
      if (isSystemError(error) || startLost(error)) {
        dropped(noticeOf(error));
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
      const first = starts.get(pointer.id) ?? (later ? { replay: true } : {});
      starts.set(pointer.id, first);
      start(pointer, pointer.thread, seq === undefined ? first : { from_seq: seq + 1 });
    }
    for (const [id, subscription] of subscriptions) {
      if (open.has(id)) continue;
      held.delete(id);
      starts.delete(id);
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
