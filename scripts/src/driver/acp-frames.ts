import { asNumber, asText, isRecord } from "../core/files.ts";
import type { HarnessEvent, TurnOutcome, Usage } from "./contract.ts";
import type { Answered, Ask, Frame, Step } from "./specs.ts";

// The Agent Client Protocol (agentclientprotocol.com): JSON-RPC 2.0, one object per line. A turn
// is one `session/prompt` request; while it runs the agent sends `session/update` notifications,
// and the request's reply, carrying `stopReason`, is the turn's last frame.

// agy acp reports a failure of its model backend (a refused request, an exhausted quota) not as
// an error but as one message chunk of its own, `\n⚠ <message>\n`, and then ends the prompt
// `end_turn`. Such a chunk closing the turn is the backend's failure; one the agent goes on past
// is only text.
const NOTICE = /^\n\u26a0 (.+)\n$/su;

type Notice = { readonly at: number; readonly message: string };

export type AcpTurn = {
  readonly id: string;
  readonly text: string;
  readonly result?: Frame;
  readonly failure?: string;
  /** agy's failure notice, while it is the last thing the turn said. */
  readonly notice?: Notice | undefined;
};

export const request = (id: string, method: string, params: Frame): Frame => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});

export const isReplyTo = (frame: Frame, id: string): boolean =>
  frame["id"] === id && frame["method"] === undefined;

const errorText = (frame: Frame): string | undefined => {
  const error = frame["error"];
  if (!isRecord(error)) return undefined;
  return asText(error["message"]) ?? JSON.stringify(error);
};

/** Sends one request and answers its result, or throws with the agent's error text. */
export const call = async (ask: Ask, method: string, params: Frame): Promise<Frame> => {
  const reply = await ask((id) => ({
    send: request(id, method, params),
    match: (frame) => isReplyTo(frame, id),
  }));
  const failed = errorText(reply);
  if (failed !== undefined) throw new Error(`${method} failed: ${failed}`);
  return isRecord(reply["result"]) ? reply["result"] : {};
};

const contentText = (content: unknown): string => {
  if (isRecord(content)) return asText(content["text"]) ?? contentText(content["content"]);
  if (Array.isArray(content)) return content.map(contentText).join("");
  return "";
};

const toolEvents = (update: Frame, opened: boolean): HarnessEvent[] => {
  const id = asText(update["toolCallId"]) ?? "tool";
  const start: HarnessEvent[] = opened
    ? [
        {
          type: "tool_start",
          id,
          name: asText(update["name"]) ?? asText(update["title"]) ?? "tool",
          input: update["rawInput"] ?? update["args"],
        },
      ]
    : [];
  const status = update["status"];
  if (status !== "completed" && status !== "failed") return start;
  const output = contentText(update["content"]);
  return [...start, { type: "tool_end", id, output, failed: status === "failed" }];
};

const updateEvents = (update: Frame): HarnessEvent[] => {
  switch (update["sessionUpdate"]) {
    case "agent_message_chunk": {
      const text = contentText(update["content"]);
      return text === "" ? [] : [{ type: "text", text }];
    }
    case "agent_thought_chunk": {
      const text = contentText(update["content"]);
      return text === "" ? [] : [{ type: "thinking", text }];
    }
    case "tool_call":
      return toolEvents(update, true);
    case "tool_call_update":
      return toolEvents(update, false);
    default:
      return [];
  }
};

export const reduceAcp = (state: AcpTurn, frame: Frame): Step<AcpTurn> => {
  if (isReplyTo(frame, state.id)) {
    const failure = errorText(frame);
    if (failure !== undefined) return [{ ...state, failure }, []];
    return [{ ...state, result: isRecord(frame["result"]) ? frame["result"] : {} }, []];
  }
  const params = frame["params"];
  if (frame["method"] !== "session/update" || !isRecord(params)) return [state, []];
  const update = isRecord(params["update"]) ? params["update"] : {};
  const events = updateEvents(update);
  if (events.length === 0) return [state, events];
  const text = events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("");
  const message =
    update["sessionUpdate"] === "agent_message_chunk" ? NOTICE.exec(text)?.[1] : undefined;
  const notice = message === undefined ? undefined : { at: state.text.length, message };
  return [{ ...state, text: state.text + text, notice }, events];
};

export const settledAcp = (state: AcpTurn): boolean =>
  state.result !== undefined || state.failure !== undefined;

const usageOf = (usage: unknown): Usage | undefined => {
  if (!isRecord(usage)) return undefined;
  const write = asNumber(usage["cachedWriteTokens"]);
  return {
    input_tokens: asNumber(usage["inputTokens"]) ?? 0,
    output_tokens: asNumber(usage["outputTokens"]) ?? 0,
    thinking_tokens: asNumber(usage["thoughtTokens"]) ?? 0,
    cache_read_tokens: asNumber(usage["cachedReadTokens"]) ?? 0,
    ...(write === undefined ? {} : { cache_write_tokens: write }),
    total_tokens: asNumber(usage["totalTokens"]) ?? 0,
  };
};

const statusOf = (stop: string | undefined): TurnOutcome["status"] => {
  if (stop === "end_turn") return "success";
  if (stop === "cancelled") return "interrupted";
  return "error";
};

export const acpOutcome = (state: AcpTurn): TurnOutcome => {
  const stop = asText(state.result?.["stopReason"]);
  const notice = stop === "end_turn" ? state.notice : undefined;
  const status = state.failure === undefined && notice === undefined ? statusOf(stop) : "error";
  const usage = usageOf(state.result?.["usage"]);
  const error =
    state.failure ??
    notice?.message ??
    (status === "error" ? `the agent stopped: ${stop}` : undefined);
  return {
    status,
    response: notice === undefined ? state.text : state.text.slice(0, notice.at),
    ...(stop === undefined ? {} : { harness_status: stop }),
    ...(error === undefined ? {} : { error }),
    ...(usage === undefined ? {} : { usage }),
  };
};

// A runner has no person to ask, so a permission request is declined; a preset that should never
// be asked is one the harness is launched with.
export const declinePermission = (frame: Frame): Answered | undefined => {
  const params = frame["params"];
  if (frame["method"] !== "session/request_permission" || !isRecord(params)) return undefined;
  const options = Array.isArray(params["options"]) ? params["options"].filter(isRecord) : [];
  const reject = options.find((option) => asText(option["kind"])?.startsWith("reject") === true);
  const optionId = reject === undefined ? undefined : asText(reject["optionId"]);
  const tool = isRecord(params["toolCall"]) ? params["toolCall"] : {};
  return {
    reply: {
      jsonrpc: "2.0",
      id: frame["id"],
      result: {
        outcome:
          optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId },
      },
    },
    notice: `declined: ${asText(tool["title"]) ?? asText(tool["name"]) ?? "a permission request"}`,
  };
};
