import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Infer } from "../../vendor/surface/index.ts";
import type { inputs } from "../ops/fields.ts";
import type { Parsed } from "../ops/parse.ts";
import type { Driver } from "../driver/contract.ts";
import { deliveryUnknown } from "../device/omo-outcome.ts";
import { partialClose, stopForClose } from "./close-partial.ts";
import { closeCache } from "./close-cache.ts";
import { hookContext, pinnedSurface, requireSharedEnv, threadDriver } from "./drivers.ts";
import { hookOutcome } from "./handed.ts";
import { handedHost, type Settings } from "./env.ts";
import { asText, now, readJson, writeJson } from "./files.ts";
import { isTurnId, type ThreadId, type TurnId } from "./ids.ts";
import { claimLock, processStart, releaseLock, type RunnerLock } from "./lock.ts";
import { finalizeReceipt, cachedRefusal, persistenceWarning, Refusal } from "./result.ts";
import { noTurn } from "./retract.ts";
import { readRecord, readSession, saveRecord, threadPath, type ThreadRecord } from "./store.ts";
import { watchPaths } from "./tail.ts";
import { waitUntilQuiet } from "./turn-wait.ts";
import { targeted, withOperation } from "./operation.ts";
import { finishTurn, readResult, readTurns, turnFiles, type TurnStatus } from "./turns.ts";
import { isOpen } from "./views.ts";

const INTERRUPT_WAIT_MS = 20_000;

const addressOf = (params: { readonly thread: string; readonly all_scope?: boolean }) => ({
  address: params.thread,
  ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
});
const CLOSE_WAIT_MS = 30_000;
const GUARD_WAIT_MS = 30_000;

/** thread_interrupt's input as its parser hands it over (`ops/fields.ts`). */
export type InterruptParams = Parsed<Infer<typeof inputs.thread_interrupt>>;

export type Interrupted = {
  readonly thread: ThreadId;
  readonly interrupted: boolean;
  readonly reason?: "session_only";
  readonly turn_id?: TurnId;
  readonly status?: TurnStatus;
};

/** thread_close's input as its parser hands it over (`ops/fields.ts`). */
export type CloseParams = Parsed<Infer<typeof inputs.thread_close>>;

export type Closed = {
  readonly thread: ThreadId;
  readonly closed: boolean;
  readonly reason: "closed" | "already_closed" | "turn_running";
  readonly canceled_turns?: readonly TurnId[];
  readonly warning?: string;
};

type Hook = "interrupt_idle" | "close_thread";

const callHook = async (
  settings: Settings,
  record: ThreadRecord,
  driver: Driver,
  hook: Hook,
): Promise<boolean> => {
  const run = driver[hook];
  if (run === undefined) return false;
  const context = await hookContext(settings, record, driver);
  const outcome = await hookOutcome(
    settings,
    () => run(context, handedHost(settings)),
    (answer) => answer === true,
  );
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
};

// The turn's result, or the harness's answer that the interrupt left the turn running (a decline,
// or an answer that was lost), whichever the runner writes first.
const stopRunning = async (threadDir: string, turn: TurnId) => {
  const files = turnFiles(threadDir, turn);
  await rm(files.interrupt_answer, { force: true });
  // Watched before the interrupt is written: the runner answers only once it sees the interrupt,
  // so no answer can land before the watch is there to see it.
  const changes = watchPaths([files.dir, threadDir]);
  const deadline = Date.now() + INTERRUPT_WAIT_MS;
  try {
    await writeJson(files.interrupt, { at: now() });
    while (
      !existsSync(files.result) &&
      !existsSync(files.interrupt_answer) &&
      !existsSync(files.stopped)
    ) {
      if (Date.now() >= deadline) break;
      await changes.next();
    }
  } finally {
    changes.close();
  }
  // Both are read: a turn may end on its own while its interrupt's answer was lost.
  const result = await readResult(threadDir, turn);
  const answer = await readJson(files.interrupt_answer);
  const warning =
    result?.status === "interrupted" && !existsSync(files.result)
      ? await persistenceWarning(() => finishTurn(threadDir, result))
      : result?.warning;
  return { result, answer, warning };
};

// With no runner the harness may still hold a turn of its own (a relay session), which only the
// driver can reach, and which says whether one stopped. Only a call that names no turn reaches
// it: a named turn is never stopped by stopping another.
export const interruptThread = async (
  settings: Settings,
  params: InterruptParams,
): Promise<Interrupted> => {
  return withOperation(settings, { thread: addressOf(params) }, async (located) => {
    const { record } = targeted(located);
    const dir = threadPath(settings.stateDir, record.thread);
    const turns = await readTurns(dir);
    // With no runner the hook runs here, in the caller's env, which a shared server must not get.
    // Only a call that names no turn reaches it: a named turn is never stopped by stopping another.
    let idle = false;
    if (!turns.live && params.turn_id === undefined) {
      await requireSharedEnv(settings, record);
      idle = await callHook(settings, record, await threadDriver(record), "interrupt_idle");
    }
    const target = turns.states.find(
      (state) =>
        state.status === "running" &&
        (params.turn_id === undefined || state.request.turn_id === params.turn_id),
    );
    const named = params.turn_id;
    if (
      named !== undefined &&
      !turns.states.some((state) => state.request.turn_id === named) &&
      !(isTurnId(named) && existsSync(turnFiles(dir, named).steer))
    )
      throw noTurn(record.thread, named);
    if (target === undefined) return { thread: record.thread, interrupted: idle };
    const turn_id = target.request.turn_id;
    if (
      params.turn_id !== undefined &&
      (await threadDriver(record)).interrupt_scope === "session"
    ) {
      return { thread: record.thread, interrupted: false, turn_id, reason: "session_only" };
    }
    const { result, answer, warning } = await stopRunning(dir, turn_id);
    const lost = answer !== undefined && answer["error"] !== undefined;
    if (result === undefined && answer !== undefined && !lost) {
      return { thread: record.thread, interrupted: false, turn_id, status: "running" };
    }
    // An interrupt whose answer was lost may have stopped the turn, whatever it ended as.
    if (lost && result?.status !== "interrupted") {
      throw deliveryUnknown(
        new Refusal(
          "device_unavailable",
          asText(answer["error"]) ?? "The interrupt was not answered.",
          {
            details: { thread: record.thread, turn_id },
          },
        ),
      );
    }
    if (result?.status === "interrupted" || result?.status === "success") {
      return {
        thread: record.thread,
        interrupted: result.status === "interrupted",
        turn_id,
        status: result.status,
        ...(warning && { warning }),
      };
    }
    throw deliveryUnknown(
      new Refusal(
        "device_unavailable",
        result?.error ?? asText(answer?.["error"]) ?? "The turn did not confirm the interrupt.",
        {
          details: { thread: record.thread, turn_id },
        },
      ),
    );
  });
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
  const record = (await readRecord(dir)) ?? found;
  if (record.closed_at !== undefined) return { thread, closed: true, reason: "already_closed" };
  const closing =
    record.closing_at === undefined ? { ...record, closing_at: now(), updated_at: now() } : record;
  const cache = closeCache(settings.stateDir, closing);
  if (record.closing_at === undefined) await saveRecord(settings.stateDir, closing);
  else {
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
