import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Infer } from "../../../vendor/surface/index.ts";
import type { inputs } from "../../ops/fields.ts";
import type { Parsed } from "../../ops/parse.ts";
import { partialClose, stopForClose } from "./close-partial.ts";
import { closeCache } from "./close-cache.ts";
import { pinnedSurface } from "../drivers/drivers.ts";
import { type Settings } from "../env-secrets/env.ts";
import { now } from "../disk/files.ts";
import { type ThreadId, type TurnId } from "../primitives/ids.ts";
import { claimLock, processStart, releaseLock, type RunnerLock } from "../process/lock.ts";
import { finalizeReceipt, cachedRefusal, Refusal } from "../primitives/result.ts";
import {
  readSession,
  withRecord,
  saveRecord,
  threadPath,
  type ThreadRecord,
} from "../thread-store/store.ts";
import { watchPaths } from "../disk/tail.ts";
import { waitUntilQuiet } from "./turn-wait.ts";
import { targeted, withOperation } from "../receipts/operation.ts";
import { readTurns } from "../thread-store/turns.ts";
import { isOpen } from "../views/views.ts";
import { addressOf, callHook, stopRunning } from "./stop.ts";

const CLOSE_WAIT_MS = 30_000;

const GUARD_WAIT_MS = 30_000;

export type CloseParams = Parsed<Infer<typeof inputs.thread_close>>;

export type Closed = {
  readonly thread: ThreadId;
  readonly closed: boolean;
  readonly reason: "closed" | "already_closed" | "turn_running";
  readonly canceled_turns?: readonly TurnId[];
  readonly warning?: string;
};

// Two closes of one thread never change its record or clean up at the same time. The guard is a
// lock of its own in the thread folder, arbitrated as the runner lock is (taken by exclusive
// create, held while its holder lives, released by its holder), so one left by a closer that
// died is superseded and never has to be removed by hand. Answers the generation taken, or
// undefined when another close still holds the guard after the wait.
const takeGuard = async (guardDir: string, mine: RunnerLock): Promise<number | undefined> => {
  const deadline = Date.now() + GUARD_WAIT_MS;
  const changes = watchPaths([guardDir]);
  try {
    for (;;) {
      const claim = await claimLock(guardDir, mine);
      if (claim.kind === "won") return claim.generation;
      if (Date.now() >= deadline) return undefined;
      await changes.next();
    }
  } finally {
    changes.close();
  }
};

// The handover and the context text exist only for the harness; the transcript stays readable.
// `closing_at` refuses new messages while the cleanup runs, and `closed_at` is written only once
// it has all succeeded, so a close that failed part-way is finished by calling it again.
// Runs under the guard and on the record as it is then: another close may have finished since
// this one found the thread, and a finished close is never taken back to closing.
const closeGuarded = async (settings: Settings, found: ThreadRecord): Promise<Closed> => {
  const thread = found.thread;
  const dir = threadPath(settings.stateDir, thread);
  const transition = await withRecord(settings.stateDir, thread, async (record) => {
    if (record.closed_at !== undefined) return { record, cache: undefined };
    const closing =
      record.closing_at === undefined
        ? { ...record, closing_at: now(), updated_at: now() }
        : record;
    const cache = closeCache(settings.stateDir, closing);
    if (record.closing_at === undefined) await saveRecord(settings.stateDir, closing);
    return { record, cache };
  });
  const { record, cache } = transition;
  if (cache === undefined) return { thread, closed: true, reason: "already_closed" };
  if (record.closing_at !== undefined) {
    const confirmed = await cache.resume();
    if (confirmed !== undefined) return confirmed;
  }
  // A close that died after claiming a queued turn left its cancellation half done.
  const evidence = await stopForClose(dir, stopRunning);
  // Only the close_thread hook needs the driver. One whose pinned file changed or is gone cannot be
  // asked, so the thread closes without it and the answer says the hook was skipped.
  const pinned = await pinnedSurface(record);
  if (!("driver" in pinned)) {
    await cache.finalize();
    return {
      thread,
      closed: true,
      reason: "closed",
      ...evidence,
      warning: `The ${record.harness} driver cannot be loaded (${pinned.reason}), so its close_thread hook, if it has one, was not called.`,
    };
  }
  const { driver } = pinned;
  const remote = driver.close_thread !== undefined && (await readSession(dir)) !== undefined;
  try {
    await callHook(settings, record, driver, "close_thread");
  } catch (error) {
    // The harness answered the close without closing its side (it declined, or did not say it
    // closed): the thread stays usable, its stopped turns stopped. A failure before the harness
    // was asked leaves it closing, finished by calling close again.
    const reason = error instanceof Refusal ? error.body.details?.["reason"] : undefined;
    if (
      (reason === "close_declined" || reason === "delivery_unknown") &&
      record.closing_at === undefined
    ) {
      const partial = partialClose(error, evidence);
      if (partial instanceof Refusal)
        throw await cachedRefusal(partial, () =>
          saveRecord(settings.stateDir, { ...record, updated_at: now() }),
        );
    }
    throw partialClose(error, evidence);
  }
  const closed: Closed = { thread, closed: true, reason: "closed", ...evidence };
  if (remote) return cache.confirmed(closed);
  await cache.finalize();
  return closed;
};

// The wait for a running turn and the busy check come before the guard, so a close that only
// waits never holds up another one. A close that cannot take the guard in time answers as it
// does for a running turn: the close ahead of it is still stopping one or in a driver hook.
// Whether a runner or another closer lives is read without ever throwing. One whose pid is dead
// is gone, so an idle thread closes on a machine with no process table utility. One that lives
// but cannot be identified counts as live: the turn it has open, or the guard it holds, answers
// `turn_running`. This closer's own start time may be unreadable too; its guard then holds
// while its pid lives.
export const closeThread = async (settings: Settings, params: CloseParams): Promise<Closed> => {
  const wait_ms = params.wait_ms ?? CLOSE_WAIT_MS;
  return withOperation(settings, { thread: addressOf(params) }, async (located) => {
    const { record } = targeted(located);
    const thread = record.thread;
    if (record.closed_at !== undefined) return { thread, closed: true, reason: "already_closed" };
    const dir = threadPath(settings.stateDir, thread);
    if (params.graceful === true) await waitUntilQuiet(settings, dir, wait_ms);
    const turns = await readTurns(dir);
    if (turns.live && turns.states.some(isOpen) && params.force !== true) {
      return { thread, closed: false, reason: "turn_running" };
    }
    const guardDir = join(dir, "closing");
    await mkdir(guardDir, { recursive: true });
    const started_at = await processStart(process.pid);
    const mine: RunnerLock = {
      at: now(),
      pid: process.pid,
      ...(started_at === undefined ? {} : { started_at }),
    };
    const generation = await takeGuard(guardDir, mine);
    if (generation === undefined) return { thread, closed: false, reason: "turn_running" };
    return finalizeReceipt(
      () => closeGuarded(settings, record),
      () => releaseLock(guardDir, generation, mine),
    );
  });
};
