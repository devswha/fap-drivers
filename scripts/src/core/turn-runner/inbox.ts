import { join } from "node:path";
import type { SteerOffer } from "../../driver-kit/contract.ts";
import type { EnvCheck } from "../env-secrets/env-check.ts";
import { now, writeJson } from "../disk/files.ts";
import type { TurnId } from "../primitives/ids.ts";
import { listSlots, takeSteer, turnFiles } from "../thread-store/slots.ts";
import {
  markDispatching,
  publishSettlement,
  readSteer,
  settleSteer,
  type SteerSlot,
} from "../thread-store/steers.ts";
import { watchPaths } from "../disk/tail.ts";
import { closeListenerOnce, hangBell } from "../thread-store/inbox-bell.ts";

// The steer runs as a normal turn in the place its sender reserved, with its sender's env check.
// The request is the write that settles it: from then on the slot is a turn, and its receipt can
// only say so.
export const promote = async (
  threadDir: string,
  steer: SteerSlot,
  model: string,
): Promise<void> => {
  const { slot, request } = steer;
  if (!(await takeSteer(threadDir, slot))) return;
  await writeJson(turnFiles(threadDir, slot).request, {
    turn_id: slot,
    message: request.message,
    ...(request.content === undefined ? {} : { content: request.content }),
    model,
    created_at: now(),
    ...(request.env === undefined ? {} : { env: request.env }),
  });
  await publishSettlement(threadDir, slot);
};

// Every steer of the thread, those promoted to a turn included: one may still lack its receipt.
const steerSlots = async (threadDir: string): Promise<SteerSlot[]> => {
  const slots = await listSlots(threadDir);
  const found = await Promise.all(slots.map((slot) => readSteer(threadDir, slot)));
  return found.filter((steer) => steer !== undefined);
};

// One pass over the steers, made by whoever holds the lock: before each turn is taken, when a
// turn ends and before a runner that cannot work the thread lets go. A steer already settled
// gets its receipt if the runner that settled it died before writing it. One that was being
// dispatched when its runner died is never resent, because the harness may already have taken
// it. A pending one is the caller's to take.
const settleAll = async (
  threadDir: string,
  take: (steer: SteerSlot) => Promise<void>,
): Promise<void> => {
  for (const steer of await steerSlots(threadDir)) {
    if (steer.outcome !== undefined) {
      await publishSettlement(threadDir, steer.slot);
      continue;
    }
    if (steer.state === "pending") await take(steer);
    if (steer.state === "dispatching") {
      await settleSteer(threadDir, steer.slot, { state: "unknown", turn_id: steer.request.target });
    }
  }
};

/** For a runner that works its thread: a pending steer becomes a turn. */
export const settleSteers = (threadDir: string, model: string): Promise<void> =>
  settleAll(threadDir, (steer) => promote(threadDir, steer, model));

// For a runner that cannot work its thread: no turn will ever take a pending steer, so its
// sender is told that it failed and why.
export const failSteers = (threadDir: string, error: string): Promise<void> =>
  settleAll(threadDir, (steer) => settleSteer(threadDir, steer.slot, { state: "failed", error }));

export type Inbox = {
  readonly steers: AsyncIterable<SteerOffer>;
  /**
   * Stops offering; a steer the harness took and never answered becomes `unknown`, one it never
   * took becomes the next turn.
   */
  readonly close: () => Promise<void>;
};

export type InboxOptions = {
  readonly threadDir: string;
  readonly target: TurnId;
  readonly model: string;
  readonly accepts: (check: EnvCheck | undefined) => boolean;
  readonly onApplied: (steer_id: string) => void;
  /** How long the watch on turns/ waits before it looks again unprompted (tail.ts). */
  readonly rescan_ms?: number;
};

// Offers each steer aimed at the running turn once. A steer is marked `dispatching` before it is
// offered, so after a crash it is known to have possibly reached the harness.
export const openInbox = (options: InboxOptions): Inbox => {
  const { threadDir, target } = options;
  const offered = new Map<TurnId, SteerSlot>();
  const answered = new Set<TurnId>();
  const writes: Promise<void>[] = [];
  const queue: { readonly offer: SteerOffer; readonly check: EnvCheck | undefined }[] = [];
  let closed = false;
  // Set only while close() refuses the offers the harness never took.
  let draining = false;
  let wake: (() => void) | undefined;
  const changes = watchPaths([join(threadDir, "turns")], options.rescan_ms);
  let unhang: () => Promise<void>;
  try {
    unhang = hangBell(threadDir, changes.poke);
  } catch (error) {
    changes.close();
    throw error;
  }
  // Scans and receipt writes can fail long before the driver returns. Observe them
  // immediately, but let close join every writer before publishing final receipts.
  const failures: unknown[] = [];
  const observe = async (operation: () => Promise<void>): Promise<void> => {
    try {
      await operation();
    } catch (error) {
      failures.push(error);
    }
  };
  const answer = (steer: SteerSlot, write: () => Promise<void>): void => {
    if ((closed && !draining) || answered.has(steer.slot)) return;
    answered.add(steer.slot);
    writes.push(observe(write));
  };
  const offer = async (steer: SteerSlot): Promise<void> => {
    if (!(await takeSteer(threadDir, steer.slot))) return;
    offered.set(steer.slot, steer);
    await markDispatching(threadDir, steer.slot);
    const item: SteerOffer = {
      id: steer.request.id,
      text: steer.request.message,
      ...(steer.request.content === undefined ? {} : { content: steer.request.content }),
      ack: () => {
        answer(steer, async () => {
          await settleSteer(threadDir, steer.slot, { state: "applied", turn_id: target });
          options.onApplied(steer.request.id);
        });
      },
      refuse: () => {
        answer(steer, () => promote(threadDir, steer, options.model));
      },
      unknown: () => {
        answer(steer, () =>
          settleSteer(threadDir, steer.slot, { state: "unknown", turn_id: target }),
        );
      },
    };
    queue.push({ offer: item, check: steer.request.env });
    wake?.();
  };
  const scan = async (): Promise<void> => {
    for (;;) {
      if (closed) return;
      for (const steer of await steerSlots(threadDir)) {
        const unsettled = steer.outcome === undefined && steer.state === "pending";
        const fresh = unsettled && !offered.has(steer.slot);
        if (fresh && steer.request.target === target && !closed) await offer(steer);
      }
      await changes.next();
    }
  };
  const scanning = observe(scan);
  async function* steers(): AsyncGenerator<SteerOffer> {
    for (;;) {
      if (closed) return;
      const next = queue.shift();
      if (next !== undefined) {
        if (options.accepts(next.check)) yield next.offer;
        else next.offer.refuse();
        continue;
      }
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
      wake = undefined;
    }
  }
  return {
    steers: steers(),
    close: closeListenerOnce(async () => {
      closed = true;
      changes.close();
      wake?.();
      await observe(unhang);
      await scanning;
      // An offer still queued never reached the harness: it becomes the next turn, as a refused
      // one does. Only an offer the harness took and never answered is `unknown`.
      draining = true;
      for (const { offer: queued } of queue.splice(0)) queued.refuse();
      draining = false;
      await Promise.all(writes);
      await observe(() => settleSteers(threadDir, options.model));
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, "Steer inbox failed");
    }),
  };
};
