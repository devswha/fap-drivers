import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";

import type { Infer } from "../../../vendor/surface/index.ts";
import type { inputs } from "../../ops/fields.ts";
import type { Parsed } from "../../ops/parse.ts";
import type { Driver } from "../../driver-kit/contract.ts";
import { deliveryUnknown } from "../../device/omo-outcome.ts";

import { hookContext, requireSharedEnv, threadDriver } from "../drivers/drivers.ts";
import { hookOutcome } from "./handed.ts";
import { handedHost, type Settings } from "../env-secrets/env.ts";
import { asText, now, readJson, writeJson } from "../disk/files.ts";
import { isTurnId, type ThreadId, type TurnId } from "../primitives/ids.ts";

import { persistenceWarning, Refusal } from "../primitives/result.ts";
import { noTurn } from "./retract.ts";
import { threadPath, type ThreadRecord } from "../thread-store/store.ts";
import { watchPaths } from "../disk/tail.ts";

import { targeted, withOperation } from "../receipts/operation.ts";
import {
  finishTurn,
  readResult,
  readTurns,
  turnFiles,
  type TurnStatus,
} from "../thread-store/turns.ts";

const INTERRUPT_WAIT_MS = 20_000;

export const addressOf = (params: { readonly thread: string; readonly all_scope?: boolean }) => ({
  address: params.thread,
  ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
});

/** thread_interrupt's input as its parser hands it over (`ops/fields.ts`). */
export type InterruptParams = Parsed<Infer<typeof inputs.thread_interrupt>>;

export type Interrupted = {
  readonly thread: ThreadId;
  readonly interrupted: boolean;
  readonly reason?: "session_only";
  readonly turn_id?: TurnId;
  readonly status?: TurnStatus;
};

type Hook = "interrupt_idle" | "close_thread";

export const callHook = async (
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
export const stopRunning = async (threadDir: string, turn: TurnId) => {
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
