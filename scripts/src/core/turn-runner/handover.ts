import { join } from "node:path";
import { unmatched } from "../env-secrets/env-check.ts";
import type { TurnId } from "../primitives/ids.ts";
import { isLive, isSameProcess, readLock, seatOf, type RunnerLock } from "../process/lock.ts";
import { readSteer } from "../thread-store/steers.ts";
import { watchPaths } from "../disk/tail.ts";
import { readResult } from "../thread-store/turns.ts";

// How long a runner may take to show it took the values handed to it (its seat), or to open the
// pipe they come over.
export const HANDOVER_MS = 30_000;

// What the call published, answered (a turn's result or a steer's settled outcome), was taken.
// Otherwise only the current lock counts: unreleased, at this generation or a newer one, its pid
// positively the process that started then (never "unknown"), its seat written by that same
// process, and seat and lock both holding hashes of the handed values. The lock is read again
// after the process lookup, so a release or successor in between is seen. Nothing else counts,
// an exit code least.
const settled = async (threadDir: string, published: TurnId | undefined): Promise<boolean> => {
  if (published === undefined) return false;
  // The steer first: a settled steer's slot may hold a result that is no turn's (steers.ts).
  return (
    (await readSteer(threadDir, published))?.outcome !== undefined ||
    (await readResult(threadDir, published)) !== undefined
  );
};

const acknowledged = async (
  threadDir: string,
  generation: number,
  handed: Readonly<Record<string, string>>,
  published: TurnId | undefined,
): Promise<boolean> => {
  if (await settled(threadDir, published)) return true;
  const names = Object.keys(handed);
  const holder = await readLock(threadDir);
  if (
    holder?.pid === undefined ||
    holder.generation < generation ||
    holder.released_at !== undefined
  )
    return false;
  if (!(await isSameProcess(holder.pid, holder.started_at))) return false;
  const seat = await seatOf(threadDir, holder.generation);
  if (seat?.pid !== holder.pid || seat.started_at !== holder.started_at) return false;
  const compatible = (lock: RunnerLock) =>
    names.length === 0 ||
    (lock.env !== undefined && unmatched(lock.env, handed, names).length === 0);
  const current = await readLock(threadDir);
  return (
    current !== undefined &&
    current.generation === holder.generation &&
    current.pid === holder.pid &&
    current.started_at === holder.started_at &&
    current.released_at === undefined &&
    compatible(seat) &&
    compatible(current)
  );
};

export const handedOver = async (
  threadDir: string,
  claimed: { readonly generation: number; readonly published: TurnId | undefined },
  handed: Readonly<Record<string, string>>,
  ended: Promise<unknown>,
): Promise<void> => {
  const changes = watchPaths([threadDir, join(threadDir, "turns")]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), HANDOVER_MS);
  });
  const { generation, published } = claimed;
  try {
    for (;;) {
      if (await acknowledged(threadDir, generation, handed, published)) return;
      const current = await readLock(threadDir);
      if (current?.generation === generation && current.released_at !== undefined) {
        if (await acknowledged(threadDir, generation, handed, published)) return;
        throw new Error("The runner released its generation without taking the work.");
      }
      const next = await Promise.race([
        changes.next().then(() => "changed" as const),
        ended.then(() => "ended" as const),
        late,
      ]);
      if (next === "changed") continue;
      if (await acknowledged(threadDir, generation, handed, published)) return;
      throw new Error(
        next === "late"
          ? "The runner did not take its environment in time."
          : "The runner ended before taking its environment.",
      );
    }
  } finally {
    clearTimeout(timer);
    changes.close();
  }
};

/**
 * A call that found a runner already holding the thread, with values to hand: that runner, or
 * the successor it hands the thread to, must be seen taking them before the call is answered.
 * A runner retaking the thread writes its seat after its lock, so an identified holder whose seat
 * is not there yet is waited for; once no runner holds the thread the caller starts one itself.
 */
export const heldOver = async (
  threadDir: string,
  handed: Readonly<Record<string, string>>,
  published: TurnId | undefined,
): Promise<"taken" | "released"> => {
  const changes = watchPaths([threadDir, join(threadDir, "turns")]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), HANDOVER_MS);
  });
  try {
    for (;;) {
      if (await acknowledged(threadDir, 0, handed, published)) return "taken";
      const holder = await readLock(threadDir);
      if (!(await isLive(holder))) return "released";
      // A holder already seated and still not acceptable (other values, an identity that cannot be
      // proven) never will be: only a seat still on its way is waited for.
      const seat = holder === undefined ? undefined : await seatOf(threadDir, holder.generation);
      if (seat?.pid !== undefined && seat.pid === holder?.pid) {
        // The seat may have been written since the first look: it is judged again before refusing.
        if (await acknowledged(threadDir, 0, handed, published)) return "taken";
        throw new Error("The runner holding the thread cannot take these values.");
      }
      const next = await Promise.race([changes.next().then(() => "changed" as const), late]);
      if (next === "changed") continue;
      if (await acknowledged(threadDir, 0, handed, published)) return "taken";
      throw new Error("No current compatible runner took the work in time.");
    }
  } finally {
    clearTimeout(timer);
    changes.close();
  }
};
