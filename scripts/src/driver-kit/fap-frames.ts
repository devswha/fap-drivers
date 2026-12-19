import { asNumber, asText } from "../core/disk/files.ts";
import type { FinalStatus, SessionRef, TurnOutcome, Usage } from "./contract.ts";
import type { Frame, PromptAck, Step, SteerAck } from "./specs.ts";

// The agent-to-host frames of FAP (fap-spec.ts) folded into one turn.
export type Fap = {
  /** The prompt's request id; its ack opens the turn to the agent's frames. */
  readonly id: string;
  readonly turn_id: string;
  readonly acked: boolean;
  readonly text: string;
  readonly ended?: Frame;
  readonly session?: SessionRef;
  readonly usage?: Usage;
  readonly cost_usd?: number;
};

const textOf = (frame: Frame): string => asText(frame["text"]) ?? "";

// A frame belongs to the turn once the agent has acked its prompt, until its turn_ended, unless
// the frame names another turn. A late frame of the turn before (its text, its turn_ended) is
// dropped, so it can never end or fill the next one. `session` names the agent's conversation,
// not a turn, so it counts whenever it comes.
const belongs = (state: Fap, frame: Frame): boolean => {
  if (frame["type"] === "session") return true;
  if (!state.acked || state.ended !== undefined) return false;
  const named = frame["turn_id"];
  return named === undefined || named === state.turn_id;
};

const fold = (state: Fap, frame: Frame): Step<Fap> => {
  switch (frame["type"]) {
    case "assistant": {
      const text = textOf(frame);
      return [{ ...state, text: state.text + text }, [{ type: "text", text }]];
    }
    case "thinking":
      return [state, [{ type: "thinking", text: textOf(frame) }]];
    case "notice":
      return [state, [{ type: "notice", text: textOf(frame) }]];
    case "tool_start":
      return [
        state,
        [
          {
            type: "tool_start",
            id: asText(frame["id"]) ?? "",
            name: asText(frame["name"]) ?? "tool",
            input: frame["input"],
          },
        ],
      ];
    case "tool_end": {
      const output = asText(frame["output"]);
      return [
        state,
        [
          {
            type: "tool_end",
            id: asText(frame["id"]) ?? "",
            ...(output === undefined ? {} : { output }),
            ...(frame["failed"] === true ? { failed: true } : {}),
          },
        ],
      ];
    }
    case "usage": {
      const count = (name: string): number => asNumber(frame[name]) ?? 0;
      const [input_tokens, output_tokens, cache_read_tokens, thinking_tokens] = [
        count("input_tokens"),
        count("output_tokens"),
        count("cache_read_tokens"),
        count("thinking_tokens"),
      ];
      const usage: Usage = {
        input_tokens,
        output_tokens,
        cache_read_tokens,
        thinking_tokens,
        total_tokens: input_tokens + output_tokens + cache_read_tokens + thinking_tokens,
      };
      const cost_usd = asNumber(frame["cost_usd"]);
      return [
        { ...state, usage, ...(cost_usd === undefined ? {} : { cost_usd }) },
        [{ type: "usage", usage, ...(cost_usd === undefined ? {} : { cost_usd }) }],
      ];
    }
    case "session": {
      const id = asText(frame["id"]);
      if (id === undefined) return [state, []];
      const file = asText(frame["file"]);
      return [{ ...state, session: { id, ...(file === undefined ? {} : { file }) } }, []];
    }
    case "turn_ended":
      return [{ ...state, ended: frame }, []];
    default:
      return [state, []];
  }
};

export const reduce = (state: Fap, frame: Frame): Step<Fap> => {
  if (!state.acked && ackOf(frame, state.id) !== undefined) return [{ ...state, acked: true }, []];
  return belongs(state, frame) ? fold(state, frame) : [state, []];
};

const FINAL: readonly FinalStatus[] = ["success", "error", "canceled", "interrupted"];

export const outcomeOf = (state: Fap): TurnOutcome => {
  const ended = state.ended ?? {};
  const reported = FINAL.find((status) => status === ended["status"]);
  const error = asText(ended["error"]);
  const status = reported ?? "error";
  return {
    status,
    response: asText(ended["response"]) ?? state.text,
    harness_status: asText(ended["status"]) ?? "missing",
    ...(error === undefined
      ? reported === undefined
        ? { error: `the agent ended the turn with status ${JSON.stringify(ended["status"])}` }
        : {}
      : { error }),
    ...(state.usage === undefined ? {} : { usage: state.usage }),
    ...(state.cost_usd === undefined ? {} : { cost_usd: state.cost_usd }),
  };
};

export const ackOf = (frame: Frame, id: string): Frame | undefined =>
  frame["type"] === "ack" && frame["id"] === id ? frame : undefined;

export const promptAck = (frame: Frame): PromptAck => {
  const status = frame["status"];
  if (status === "active" || status === "queued") return status;
  return { rejected: asText(frame["reason"]) ?? `ack status ${JSON.stringify(status)}` };
};

export const steerAck = (frame: Frame): SteerAck =>
  frame["status"] === "applied" ? "applied" : "not_applied";
