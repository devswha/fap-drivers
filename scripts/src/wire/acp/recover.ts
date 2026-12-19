import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import type { HarnessEvent, Recorded, TurnInput } from "../../driver-kit/contract.ts";
import type { Ask, Recovered } from "../../driver-kit/specs.ts";
import { call } from "./jsonrpc.ts";
import { outcomeOf } from "./prompt.ts";
import type { Session } from "./session.ts";
import { errorIn, reduceTurn, type AcpTurn } from "./turn.ts";
import { newFold } from "./updates.ts";

// What became of a v2 turn a dead runner claimed. The core asks only once that runner's agent is
// gone, and the new runner starts a new agent, so nothing can still be running it: the turn either
// ended where the dead runner could see it, or the agent remembers how it ended, or it is lost.
//
// - The dead runner's part of the record holds an idle with a stop reason after its work: it
//   ended so. A snapshot the new agent sends on resume ends nothing.
// - Else the log shows the agent accepted the turn's prompt (the reply naming the user message),
//   and `session/status` answers an `idle` snapshot with a stop reason: it ended with that reason.
//   The schema has a client never count a snapshot as a new completion, so a snapshot for a turn
//   the agent never accepted is the last turn's, and one without a stop reason says nothing.
// - Anything else is lost, its prompt never resent: an agent that went down in the middle of an
//   accepted turn and reports an older stop reason cannot be told apart from one that finished it.

const parsed = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    // A line the dead runner was writing when it died is cut short: it says nothing.
    return undefined;
  }
};

const isInitialized = (frame: Json): boolean =>
  isRecord(frame["result"]) && typeof frame["result"]["protocolVersion"] === "number";

// The record holds the dead runner's frames and then each recovering runner's: a new agent's
// initialize reply, and the state snapshot it sends on session/resume. A recovering runner always
// starts and initializes a new agent before it reads the record, and the dead runner's own
// initialize reply, when it was copied at all, comes before its prompt was accepted. So the dead
// runner's frames end at the first initialize reply after that acceptance; without an acceptance
// the turn is lost whatever the rest says.
const isAcceptance = (frame: Json): boolean =>
  isRecord(frame["result"]) && typeof frame["result"]["messageId"] === "string";

const deadRunners = (recorded: Recorded): Json[] => {
  const frames = recorded.lines.map(parsed).filter(isRecord);
  const accepted = frames.findIndex(isAcceptance);
  if (accepted < 0) return frames;
  const fresh = frames.findIndex((frame, index) => index > accepted && isInitialized(frame));
  return fresh < 0 ? frames : frames.slice(0, fresh);
};

/** The reply to the turn's prompt, which names the user message the agent made of it. */
const acceptedIn = (logged: readonly Json[]): string | undefined =>
  logged
    .map((frame) => (isRecord(frame["result"]) ? asText(frame["result"]["messageId"]) : undefined))
    .find((id) => id !== undefined);

export const recoverTurn = async (
  turn: TurnInput,
  recorded: Recorded,
  ask: Ask,
  session: Session | undefined,
  tell?: (event: HarnessEvent) => void,
): Promise<Recovered<AcpTurn>> => {
  if (session === undefined) return undefined;
  const logged = deadRunners(recorded);
  const accepted = acceptedIn(logged);
  const start: AcpTurn = {
    id: Bun.randomUUIDv7(),
    version: "v2",
    session,
    fold: newFold(turn.turn_id),
    text: "",
    ...(accepted === undefined ? {} : { accepted }),
  };
  const known = logged.reduce<AcpTurn>((state, frame) => reduceTurn(state, frame)[0], start);
  const finished = (result: Json): Recovered<AcpTurn> => ({
    kind: "finished",
    outcome: outcomeOf(result, errorIn(result), known.text),
  });
  // A record's idle may be the new agent's resume snapshot, which names no stop reason for a turn
  // it went down in: only one that names a reason ended the turn.
  if (typeof known.result?.["stopReason"] === "string") return finished(known.result);
  if (accepted === undefined || session.granted["recover"] !== true) return undefined;
  const answer = await call(ask, "session/status", { sessionId: session.id });
  const snapshot = isRecord(answer["state"]) ? answer["state"] : {};
  if (snapshot["state"] !== "idle" || typeof snapshot["stopReason"] !== "string") return undefined;
  tell?.({
    type: "vocabulary",
    event: {
      kind: "notice",
      severity: "warning",
      title: "Recovered turn from session/status; frames sent after the runner died may be missing",
    },
  });
  return finished(snapshot);
};
