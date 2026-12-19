import { reachOf, resolveMachine } from "./machines.ts";
import { subscribeOn } from "./events.ts";
import { mkdir } from "node:fs/promises";
import type { Settings } from "../core/env-secrets/env.ts";
import { pollManyOn } from "./poll-many-on.ts";
import { watchPolls } from "./watch-polls.ts";
import { ledgerPath } from "../core/process/writer-ledger.ts";
import type { FollowOptions, WatchLine } from "../core/calls/follow.ts";
import { Refusal } from "../core/primitives/result.ts";
import { RESCAN_MS, watchPaths } from "../core/disk/tail.ts";
import {
  isReachPointer,
  loadPointers,
  pointerDir,
  readWatchCursor,
  remotesDir,
  writeWatchCursor,
  type Pointer,
} from "./pointers.ts";
import { isSystemError } from "../core/disk/files.ts";
import type { Route } from "./route.ts";
import { hostSetting } from "../core/primitives/host-names.ts";

// A dropped subscription is redialled on the next pointer change or rescan. The rescan is slow by
// default so a device that stays down is not redialled in a loop; the variable sets another
// interval, which a test lowers so it need not wait the default out.
const RESCAN_ENV = "FAP_DRIVERS_POINTER_RESCAN_MS";

const rescanMs = (settings: Settings): number => {
  const set = Number(hostSetting(settings.env, RESCAN_ENV) ?? Number.NaN);
  return Number.isFinite(set) && set > 0 ? set : RESCAN_MS;
};

type Subscription = { readonly abort: AbortController; readonly ended: Promise<void> };

// A subscription cut before its start arrived ends with cursor_unknown on every route
// (link/redial.ts `resumeAfter`) and is redialled from where the thread stands then, which can
// pass over turns that began and ended in between, so the watch says so instead of going on as
// if nothing was missed.
const startLost = (error: unknown): error is Refusal =>
  error instanceof Refusal && error.body.details?.["reason"] === "cursor_unknown";

const replayFrom = (firstTurn: string | undefined): FollowOptions =>
  firstTurn === undefined ? { replay: true } : { from_turn: firstTurn };

const noticeOf = (error: Error): string =>
  startLost(error)
    ? `subscription dropped before its start was known, events in between may be missing; redialled on the next change: ${error.message}`
    : `subscription dropped, redialled on the next change: ${error.message}${error instanceof Refusal && error.body.next_action ? ` ${error.body.next_action}` : ""}`;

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
  const lifetime = new AbortController();
  const end = AbortSignal.any([signal, lifetime.signal]);
  const interval = rescanMs(settings);
  const polls = watchPolls(pollManyOn(settings), Math.min(60_000, interval), end);
  const changes = watchPaths(
    [dir, settings.stateDir, ledgerPath(pointerDir(settings.stateDir, "watch"))],
    interval,
  );
  let ready = Promise.withResolvers<void>();
  const close = (): void => {
    changes.close();
    ready.resolve();
  };
  end.addEventListener("abort", close);
  const subscriptions = new Map<string, Subscription>();
  const lastSeq = new Map<string, number>();
  // The start each pointer was first followed from: where its thread stood when the watch began,
  // or, for a pointer that appeared later, its first turn.
  const starts = new Map<string, FollowOptions>();
  const lines: WatchLine[] = [];
  let defect: unknown;
  const follow = async (
    pointer: Pointer,
    route: Route,
    options: FollowOptions,
    abort: AbortController,
  ) => {
    const name = `${pointer.device}/${pointer.name}`;
    const rememberStart = (): void => {
      if (lastSeq.get(pointer.id) === undefined) {
        starts.set(pointer.id, replayFrom(pointer.first_turn));
      }
    };
    const dropped = (notice: string): void => {
      rememberStart();
      lines.push({ name, notice });
      ready.resolve();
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
      for await (const event of subscribeOn(settings, current, options, abort.signal, polls)) {
        if ("seq" in event) {
          lastSeq.set(pointer.id, event.seq);
          await writeWatchCursor(settings.stateDir, pointer.id, event.seq);
        }
        if (event.kind === "cursor") continue;
        lines.push({ name, event });
        ready.resolve();
      }
    } catch (error) {
      // A refusal is the reach saying it stopped, and a system error is this machine failing to
      // start or keep the reach for now: either drops only this subscription, redialled like a
      // dropped reach. Anything else is a defect here and ends the watch instead of vanishing.
      if (abort.signal.aborted) return;
      if (
        isSystemError(error) ||
        startLost(error) ||
        (error instanceof Refusal && error.body.details?.["reason"] === "device_skill_outdated")
      ) {
        dropped(noticeOf(error));
      } else if (error instanceof Refusal) {
        rememberStart();
      } else {
        defect ??= error;
        ready.resolve();
      }
    }
  };
  const start = (pointer: Pointer, thread: string, options: FollowOptions): void => {
    const abort = new AbortController();
    const ended = follow(
      pointer,
      { device: pointer.device, thread, pointer },
      options,
      abort,
    ).finally(() => {
      subscriptions.delete(pointer.id);
    });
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
      if (subscriptions.has(pointer.id)) continue;
      let seq = lastSeq.get(pointer.id);
      if (seq === undefined) {
        const persisted = await readWatchCursor(settings.stateDir, pointer.id);
        if (persisted !== undefined) {
          lastSeq.set(pointer.id, persisted);
          seq = persisted;
        }
      }
      const first = starts.get(pointer.id) ?? (later ? { replay: true } : {});
      starts.set(pointer.id, first);
      start(pointer, pointer.thread, seq === undefined ? first : { from_seq: seq + 1 });
    }
    for (const id of starts.keys()) {
      if (open.has(id)) continue;
      const subscription = subscriptions.get(id);
      subscription?.abort.abort();
      await subscription?.ended;
      lastSeq.delete(id);
      starts.delete(id);
    }
  };
  // Output is not a change to pointer membership. An event from an active thread must never
  // re-arm an idle sibling just to print it.
  const discover = async () => {
    await sync(false);
    while (!end.aborted) {
      await changes.next();
      if (end.aborted) return;
      await sync(true);
      polls.refresh();
    }
  };
  const discovery = discover().catch((error: unknown) => {
    defect = error;
    ready.resolve();
  });
  try {
    while (!end.aborted) {
      if (defect !== undefined) throw defect;
      yield* lines.splice(0);
      if (!lines.length && !end.aborted && defect === undefined) await ready.promise;
      ready = Promise.withResolvers<void>();
    }
  } finally {
    lifetime.abort();
    changes.close();
    end.removeEventListener("abort", close);
    await discovery;
    for (const subscription of subscriptions.values()) subscription.abort.abort();
    await Promise.all([...subscriptions.values()].map((subscription) => subscription.ended));
    await polls.drained();
  }
}
