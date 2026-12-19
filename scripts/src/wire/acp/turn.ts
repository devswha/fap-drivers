import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import type { ContentBlock } from "../../core/content/content.ts";
import type { VocabularyBody } from "../../core/events/vocabulary.ts";
import { isExtension } from "../../driver-kit/capabilities.ts";
import type { HarnessEvent, TurnOutcome } from "../../driver-kit/contract.ts";
import type { Frame, Step } from "../../driver-kit/specs.ts";
import type { AcpVersion } from "./capabilities.ts";
import { ACP_ERRORS, errorOf, isReplyTo } from "./jsonrpc.ts";
import { outcomeOf, usageOf } from "./prompt.ts";
import { AUTH_REQUIRED, SIGN_IN, type Session } from "./session.ts";
import { foldUpdate, updateOf, type Fold } from "./updates.ts";
import { foldUpdateV2 } from "./updates-v2.ts";

// One turn of the generic wire. On v1 the prompt's reply ends it, and the wire writes the idle
// state v1 has no update for. On v2 the reply only accepts the prompt and names the user message;
// the turn ends at the `state_update` that reports `idle`, whose stop reason is the outcome.

export type AcpTurn = {
  readonly id: string;
  readonly version: AcpVersion;
  readonly session?: Session;
  readonly fold: Fold;
  readonly text: string;
  /** v2: the user message the agent made of the prompt, once it accepted it. */
  readonly accepted?: string;
  /** v2: a \`running\` or \`requires_action\` state was seen since the prompt was sent. */
  readonly working?: boolean;
  /** v2: the end an \`idle\` after that work reported, held until the prompt's reply is in. */
  readonly ending?: Json;
  /** The turn's end: the v1 reply's result, or v2's idle state as \`{ stopReason, usage }\`. */
  readonly result?: Json;
  readonly failure?: string;
  /** The JSON-RPC error code of a failed prompt, where the agent gave one. */
  readonly failure_code?: number;
  /** The extension block types the prompt carried, which only the agent's answer can refuse. */
  readonly extensions?: readonly string[];
  /** The session's cost when the turn began, and the last the turn saw (USD, cumulative). */
  readonly costFrom?: number;
  readonly costTo?: number;
};

/** The extension block types of a turn's content, for the turn's state. */
export const extensionsOf = (
  content: readonly ContentBlock[] | undefined,
): { readonly extensions?: readonly string[] } => {
  const types = [...new Set((content ?? []).map((block) => block.type).filter(isExtension))];
  return types.length === 0 ? {} : { extensions: types };
};

// A prompt with an extension block is checked by nothing but the agent, which answers a type it
// does not take with invalid params; the failure names the types it may have refused.
const failureOf = (
  state: AcpTurn,
  failed: { readonly code?: number; readonly message: string },
): string => {
  if (failed.code === ACP_ERRORS.auth_required) return AUTH_REQUIRED;
  if (failed.code === ACP_ERRORS.invalid_params && state.extensions !== undefined)
    return `${failed.message} (the prompt held extension blocks of type ${state.extensions.join(", ")}, which the agent may not take)`;
  return failed.message;
};

const vocabulary = (event: VocabularyBody): HarnessEvent => ({ type: "vocabulary", event });

const textIn = (block: ContentBlock): string =>
  asText(Object.entries(block).find(([name]) => name === "text")?.[1]) ?? "";

const said = (event: VocabularyBody): string => {
  if (event.kind === "message_chunk" && event.role === "assistant") return textIn(event.content);
  if (event.kind === "message" && event.role === "assistant")
    return (event.content ?? []).map(textIn).join("");
  return "";
};

const ended = (state: AcpTurn, result: Json): Step<AcpTurn> => {
  const tokens = usageOf(result["usage"]);
  return [{ ...state, result }, tokens === undefined ? [] : [{ type: "usage", usage: tokens }]];
};

/** What an \`idle\` state says of the turn it ends: its stop reason, usage and error, as sent. */
const endOf = (update: Json): Json =>
  Object.fromEntries(
    Object.entries(update).filter(([name]) => ["stopReason", "usage", "error"].includes(name)),
  );

const replied = (state: AcpTurn, frame: Frame): Step<AcpTurn> => {
  const failed = errorOf(frame);
  if (failed !== undefined)
    return [
      {
        ...state,
        failure: failureOf(state, failed),
        ...(failed.code === undefined ? {} : { failure_code: failed.code }),
      },
      [],
    ];
  const result = isRecord(frame["result"]) ? frame["result"] : {};
  if (state.version === "v2") {
    const accepted = { ...state, accepted: asText(result["messageId"]) ?? "" };
    return state.ending === undefined ? [accepted, []] : ended(accepted, state.ending);
  }
  const [next, events] = ended(state, result);
  const stop = asText(result["stopReason"]);
  const idle = vocabulary({
    kind: "state",
    state: "idle",
    ...(stop === undefined ? {} : { stop_reason: stop }),
  });
  return [next, [...events, idle]];
};

// v2: a turn ends at the first \`idle\` that follows a \`running\` or \`requires_action\` seen since its
// prompt was sent, once the prompt's reply is in. An \`idle\` with no work before it is a repeated
// snapshot of the last turn's end, which the schema allows, and ends nothing.
const stateStep = (state: AcpTurn, update: Json, value: string): Step<AcpTurn> => {
  if (value === "running" || value === "requires_action") return [{ ...state, working: true }, []];
  if (value !== "idle" || state.working !== true) return [state, []];
  const ending = endOf(update);
  return state.accepted === undefined
    ? [{ ...state, working: false, ending }, []]
    : ended({ ...state, working: false }, ending);
};

export const reduceTurn = (state: AcpTurn, frame: Frame): Step<AcpTurn> => {
  if (isReplyTo(frame, state.id)) return replied(state, frame);
  const update = updateOf(frame, state.session?.id);
  if (update === undefined) return [state, []];
  const event =
    state.version === "v2" ? foldUpdateV2(update, state.fold) : foldUpdate(update, state.fold);
  const usd =
    event.kind === "usage" && event.cost?.currency === "USD" ? event.cost.amount : undefined;
  if (usd !== undefined && state.session !== undefined) state.session.cost.usd = usd;
  const next = {
    ...state,
    text: state.text + said(event),
    ...(usd === undefined ? {} : { costTo: usd }),
  };
  if (state.version !== "v2" || event.kind !== "state") return [next, [vocabulary(event)]];
  const [done, events] = stateStep(next, update, event.state);
  return [done, [vocabulary(event), ...events]];
};

export const settledTurn = (state: AcpTurn): boolean =>
  state.result !== undefined || state.failure !== undefined;

/** The message of the error an \`idle\` state carries: v2 reports a failure inside a turn there. */
export const errorIn = (result: Json | undefined): string | undefined => {
  const error = result?.["error"];
  return isRecord(error) ? (asText(error["message"]) ?? JSON.stringify(error)) : undefined;
};

// ACP's cost is the session's running total: a turn is charged what it added, and nothing when
// the total before it is unknown (a session resumed from a ref that kept none, a recovered turn).
const charged = (state: AcpTurn): number | undefined =>
  state.costFrom === undefined || state.costTo === undefined
    ? undefined
    : state.costTo - state.costFrom;

export const finishTurn = (state: AcpTurn): Promise<TurnOutcome> => {
  const outcome = outcomeOf(state.result, state.failure ?? errorIn(state.result), state.text);
  const cost_usd = charged(state);
  // The session's total goes back on its ref, so the next runner, which resumes it, knows it.
  const ref =
    state.session === undefined || state.costTo === undefined
      ? {}
      : { session_ref: { id: state.session.id, cost_usd: state.costTo } };
  return Promise.resolve({
    ...outcome,
    ...(state.failure_code === ACP_ERRORS.auth_required
      ? { error_kind: "auth_required", next_action: SIGN_IN }
      : {}),
    ...(cost_usd === undefined ? {} : { cost_usd }),
    ...ref,
  });
};
