import { asNumber, asText, isRecord } from "../core/disk/files.ts";
import type { HarnessEvent, SessionRef, Usage } from "./contract.ts";
import type { Frame, PromptAck, Step, SteerAck } from "./specs.ts";

// The readers of the RPC wire the omo-compatible driver speaks (`--mode rpc` of omo, senpi and
// pi): what each frame says about the session, the turn and its usage. They live here because
// every file in src/drivers is loaded as a driver.

export type Omo = {
  readonly session?: SessionRef;
  /** An assistant message of this turn ended, so the last assistant text is this turn's. */
  readonly answered: boolean;
  readonly aborted: boolean;
  readonly failure?: string;
};

export const START: Omo = { answered: false, aborted: false };

export const fields = (value: unknown): Frame => (isRecord(value) ? value : {});

export const isResponse = (frame: Frame, command: string, id?: string): boolean =>
  frame["type"] === "response" &&
  frame["command"] === command &&
  (id === undefined || frame["id"] === id);

export const refOf = (data: Frame): SessionRef | undefined => {
  const id = asText(data["sessionId"]);
  const file = asText(data["sessionFile"]);
  return id === undefined ? undefined : { id, ...(file === undefined ? {} : { file }) };
};

// A prompt's admission names the session id; its file is the one the ready probe reported,
// when that probe saw the same session.
const responseRef = (frame: Frame, probed: SessionRef | undefined): SessionRef | undefined => {
  const data = fields(frame["data"]);
  if (!isResponse(frame, "prompt") || frame["success"] !== true) return refOf(data);
  const id = asText(fields(data["admission"])["durableSessionId"]);
  if (id === undefined) return undefined;
  return probed?.id === id ? probed : { id };
};

const withRef = (state: Omo, ref: SessionRef | undefined): Omo => {
  if (ref === undefined) return state;
  if (ref.file === undefined && state.session?.id === ref.id) return state;
  return { ...state, session: ref };
};

export const usageOf = (data: Frame): Usage | undefined => {
  const tokens = data["tokens"];
  if (!isRecord(tokens)) return undefined;
  const count = (key: string): number => asNumber(tokens[key]) ?? 0;
  return {
    input_tokens: count("input"),
    output_tokens: count("output"),
    thinking_tokens: 0,
    cache_read_tokens: count("cacheRead"),
    total_tokens: count("total"),
  };
};

const statsEvents = (frame: Frame): HarnessEvent[] => {
  if (!isResponse(frame, "get_session_stats")) return [];
  const data = fields(frame["data"]);
  const usage = usageOf(data);
  const cost_usd = asNumber(data["cost"]);
  return usage === undefined
    ? []
    : [{ type: "usage", usage, ...(cost_usd === undefined ? {} : { cost_usd }) }];
};

const deltaEvents = (event: Frame): HarnessEvent[] => {
  const delta = asText(event["delta"]) ?? "";
  if (delta === "") return [];
  if (event["type"] === "text_delta") return [{ type: "text", text: delta }];
  if (event["type"] === "thinking_delta") return [{ type: "thinking", text: delta }];
  return [];
};

const resultText = (result: Frame): string => {
  const content = result["content"];
  if (!Array.isArray(content)) return "";
  return content.flatMap((part: unknown) => asText(fields(part)["text"]) ?? []).join("");
};

/** pi's bash tool (and omp's and omo's) ends a failed command's answer with its exit code. */
export const piExitOf = (result: unknown): { readonly exit_code?: number } => {
  const code = /Command exited with code (\d+)\s*$/.exec(resultText(fields(result)))?.[1];
  return code === undefined ? {} : { exit_code: Number(code) };
};

const messageEnded = (state: Omo, message: Frame): Omo => {
  if (message["role"] !== "assistant") return state;
  switch (message["stopReason"]) {
    case "aborted":
      return { ...state, answered: true, aborted: true };
    case "error":
      return {
        ...state,
        answered: true,
        failure: asText(message["errorMessage"]) ?? "the model request failed",
      };
    default:
      return { ...state, answered: true };
  }
};

export const reduce = (state: Omo, frame: Frame, probed: SessionRef | undefined): Step<Omo> => {
  switch (frame["type"]) {
    case "response":
      return [withRef(state, responseRef(frame, probed)), statsEvents(frame)];
    case "message_update":
      return [state, deltaEvents(fields(frame["assistantMessageEvent"]))];
    case "message_end":
      return [messageEnded(state, fields(frame["message"])), []];
    case "tool_execution_start":
      return [
        state,
        [
          {
            type: "tool_start",
            id: asText(frame["toolCallId"]) ?? "tool",
            name: asText(frame["toolName"]) ?? "tool",
            input: frame["args"],
          },
        ],
      ];
    case "tool_execution_end":
      return [
        state,
        [
          {
            type: "tool_end",
            id: asText(frame["toolCallId"]) ?? "tool",
            output: resultText(fields(frame["result"])),
            failed: frame["isError"] === true,
            ...(frame["isError"] === true ? piExitOf(frame["result"]) : {}),
          },
        ],
      ];
    default:
      return [state, []];
  }
};

const rejection = (frame: Frame): string => {
  const error = asText(frame["error"]) ?? "omo refused the input";
  const code = asText(frame["errorCode"]);
  return code === undefined ? error : `${code}: ${error}`;
};

export const promptAck = (frame: Frame): PromptAck => {
  if (frame["success"] !== true) return { rejected: rejection(frame) };
  return fields(frame["data"])["disposition"] === "queued" ? "queued" : "active";
};

export const steerAck = (frame: Frame): SteerAck =>
  frame["success"] === true ? "applied" : "not_applied";
