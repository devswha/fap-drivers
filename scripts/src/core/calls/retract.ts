import { existsSync } from "node:fs";
import type { Infer } from "../../../vendor/surface/index.ts";
import type { inputs } from "../../ops/fields.ts";
import type { Parsed } from "../../ops/parse.ts";
import type { Settings } from "../env-secrets/env.ts";
import { openEventLog } from "../events/events.ts";
import { asText, CorruptStateError, type Json } from "../disk/files.ts";
import { isTurnId, ThreadId, TurnId } from "../primitives/ids.ts";
import { keyedCall, replayed } from "../receipts/keyed.ts";
import { Refusal } from "../primitives/result.ts";
import { threadPath } from "../thread-store/store.ts";
import { STATUS } from "../views/view-codec.ts";
import { cancelTurn, readTurns, turnFiles, type TurnStatus } from "../thread-store/turns.ts";

/** thread_retract's input as its parser hands it over (`ops/fields.ts`). */
export type RetractParams = Parsed<Infer<typeof inputs.thread_retract>>;

export type Retracted = {
  readonly thread: ThreadId;
  readonly turn_id: TurnId;
  readonly retracted: boolean;
  /** `too_late`: the turn had started, or ended, before the retract reached it. */
  readonly reason: "retracted" | "too_late";
  /** `canceled` once retracted; otherwise the status the turn has now. */
  readonly status: TurnStatus;
};

export type Withdrawal = { readonly retracted: boolean; readonly status: TurnStatus };

const statusOf = async (dir: string, turn: TurnId): Promise<TurnStatus | undefined> =>
  (await readTurns(dir)).states.find((state) => state.request.turn_id === turn)?.status;

// A runner takes a queued turn by creating its claim (turns.ts claimTurn), and a retract takes it
// the same way, to cancel it: the claim is created exclusively, so whichever comes first owns the
// turn. A retract that wins took a turn no runner can start any more; one that loses reads the
// turn as its winner left it. Answers undefined for a slot that holds no turn.
export const withdrawTurn = async (dir: string, turn: TurnId): Promise<Withdrawal | undefined> => {
  const before = await statusOf(dir, turn);
  if (before === undefined) return undefined;
  if (before === "queued" && (await cancelTurn(dir, turn))) {
    // Ended here, as a runner ends the turns it runs: no runner will ever announce this one.
    openEventLog(dir).end(turn, { kind: "turn_ended", status: "canceled", response: "" });
    return { retracted: true, status: "canceled" };
  }
  return { retracted: false, status: (await statusOf(dir, turn)) ?? before };
};

const retractOne = async (
  settings: Settings,
  thread: ThreadId,
  asked: string,
): Promise<Retracted> => {
  const dir = threadPath(settings.stateDir, thread);
  const turn_id = isTurnId(asked) ? asked : undefined;
  const withdrawal = turn_id === undefined ? undefined : await withdrawTurn(dir, turn_id);
  if (turn_id !== undefined && withdrawal !== undefined)
    return {
      thread,
      turn_id,
      ...withdrawal,
      reason: withdrawal.retracted ? "retracted" : "too_late",
    };
  if (turn_id !== undefined && existsSync(turnFiles(dir, turn_id).steer))
    throw new Refusal("invalid_arguments", `${turn_id} is a steer, not a queued turn.`, {
      next_action: "A steer goes into the running turn: interrupt that turn instead.",
      details: { thread, turn_id, reason: "steer_not_retractable" },
    });
  throw noTurn(thread, asked);
};

/** The refusal of a call that names a turn its thread does not have. */
export const noTurn = (thread: ThreadId, asked: string): Refusal =>
  new Refusal("not_found", `Thread ${thread} has no turn ${asked}.`, {
    next_action: "Read the thread for its turns, or pass the turn_id thread_send answered.",
    details: { thread, turn_id: asked, reason: "no_turn" },
  });

const firstOf = (stored: Json): Retracted => {
  const thread = asText(stored["thread"]);
  const turn = asText(stored["turn_id"]);
  const status = STATUS.find((candidate) => candidate === stored["status"]);
  const reason = stored["reason"];
  if (
    thread === undefined ||
    turn === undefined ||
    status === undefined ||
    typeof stored["retracted"] !== "boolean" ||
    (reason !== "retracted" && reason !== "too_late")
  )
    throw new CorruptStateError("idempotency record", "has no retract answer");
  return {
    thread: ThreadId(thread),
    turn_id: TurnId(turn),
    retracted: stored["retracted"],
    reason,
    status,
  };
};

// Only a queued turn is withdrawn: it is canceled before any runner starts it, and reads
// `canceled` from then on. The slot stays, so its id is never given to another message and a
// keyed send repeated after the retract still finds what it sent.
export const retractTurn = (settings: Settings, params: RetractParams): Promise<Retracted> =>
  keyedCall(
    settings,
    "thread_retract",
    params,
    ({ record }) => retractOne(settings, record.thread, params.turn_id),
    {
      thread: (first) => first.thread,
      replay: (stored) => replayed(firstOf(stored), stored["warning"]),
    },
  );
