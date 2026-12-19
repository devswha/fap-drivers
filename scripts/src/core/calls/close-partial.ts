import { cancelAndAnnounce, openEventLog } from "../events/events.ts";
import { endedTurns } from "../events/transcript.ts";
import type { TurnId } from "../primitives/ids.ts";
import { Refusal } from "../primitives/result.ts";
import {
  finishCanceled,
  readTurns,
  turnFiles,
  type TurnState,
  type TurnResult,
} from "../thread-store/turns.ts";
import { isOpen } from "../views/views.ts";
import { readJson, type Json } from "../disk/files.ts";

// A canceler can die between the result and its event. A running agent can
// itself return canceled, so repair only claims made to cancel a queued turn.
const announceCancellations = async (dir: string, states: readonly TurnState[]): Promise<void> => {
  const canceled = states.filter((state) => state.result?.status === "canceled");
  if (canceled.length === 0) return;
  const ended = await endedTurns(dir);
  for (const { request } of canceled) {
    const turn = request.turn_id;
    if (ended.has(turn)) continue;
    const claim = await readJson(turnFiles(dir, turn).claim);
    if (claim?.["intent"] === "cancel")
      openEventLog(dir).end(turn, { kind: "turn_ended", status: "canceled", response: "" });
  }
};

export const stopForClose = async (
  dir: string,
  stop: (
    dir: string,
    turn: TurnId,
  ) => Promise<{
    result: TurnResult | undefined;
    answer: Json | undefined;
    warning?: string | undefined;
  }>,
) => {
  const queued = await finishCanceled(dir);
  const stopped: TurnId[] = [],
    unchanged: TurnId[] = [],
    unknown: TurnId[] = [];
  let warning: string | undefined;
  const { states } = await readTurns(dir);
  await announceCancellations(dir, states);
  for (const state of states.filter(isOpen)) {
    const turn = state.request.turn_id;
    if (state.status === "queued" && (await cancelAndAnnounce(dir, turn))) {
      queued.push(turn);
      continue;
    }
    const { result, answer, warning: local } = await stop(dir, turn);
    warning ??= local;
    if (result?.status === "canceled") queued.push(turn);
    else if (result?.status === "interrupted" || answer?.["interrupted"] === true)
      stopped.push(turn);
    else if (
      answer?.["error"] === undefined &&
      (answer?.["interrupted"] === false ||
        result?.status === "success" ||
        result?.status === "error")
    )
      unchanged.push(turn);
    else unknown.push(turn);
  }
  return {
    canceled_turns: [...queued, ...stopped],
    ...(warning && { warning }),
    ...(unknown.length ? { unknown_turns: unknown } : {}),
    ...(unchanged.length ? { unchanged_turns: unchanged } : {}),
  };
};

// A close that stopped turns before the harness refused its own close changed the thread: the
// refusal says which turns it stopped, never that the thread is unchanged.
export const partialClose = (
  error: unknown,
  evidence: Awaited<ReturnType<typeof stopForClose>>,
): unknown => {
  if (!(error instanceof Refusal)) return error;
  const stopped = evidence.canceled_turns;
  const { code, message, details } = error.body;
  const uncertain =
    details?.["reason"] === "delivery_unknown" || evidence.unknown_turns !== undefined;
  if (!stopped.length && !uncertain && !evidence.unchanged_turns) return error;
  return new Refusal(
    code,
    stopped.length ? `${message} The close stopped ${stopped.join(", ")} before that.` : message,
    {
      next_action: uncertain
        ? "Read the thread to confirm its state."
        : "Read the thread before trying close again.",
      details: { ...details, ...evidence, ...(stopped.length ? { partial: true } : {}) },
    },
  );
};
