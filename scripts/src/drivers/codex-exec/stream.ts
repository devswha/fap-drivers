import type { HarnessEvent, TurnOutcome, Usage } from "../../driver-kit/contract.ts";
import type { Frame, Step } from "../../driver-kit/specs.ts";
import { asNumber, asText, isRecord } from "../../core/disk/files.ts";
import { parseAnswer } from "../codex-app/outcome.ts";

// What `codex exec --json` prints, read as the turn's events and its outcome: one JSON frame per
// line, folded into the state below.

const STDERR_TAIL = 2_000;

export type Codex = {
  readonly thread_id?: string;
  readonly messages: readonly string[];
  /** Codex's own error items and stream errors; they explain a turn that never completed. */
  readonly errors: readonly string[];
  readonly open_tools: readonly string[];
  readonly usage?: Usage;
  readonly completed: boolean;
  readonly failed?: string;
};

export const INITIAL: Codex = { messages: [], errors: [], open_tools: [], completed: false };

// Codex reports cached input inside input and reasoning inside output, so the total is their sum.
const usageOf = (value: unknown): Usage | undefined => {
  if (!isRecord(value)) return undefined;
  const input_tokens = asNumber(value["input_tokens"]) ?? 0;
  const output_tokens = asNumber(value["output_tokens"]) ?? 0;
  return {
    input_tokens,
    output_tokens,
    thinking_tokens: asNumber(value["reasoning_output_tokens"]) ?? 0,
    cache_read_tokens: asNumber(value["cached_input_tokens"]) ?? 0,
    total_tokens: input_tokens + output_tokens,
  };
};

const toolStart = (item: Frame, id: string): HarnessEvent => ({
  type: "tool_start",
  id,
  name: "shell",
  input: { command: asText(item["command"]) ?? "" },
});

const commandItem = (state: Codex, item: Frame, id: string, done: boolean): Step<Codex> => {
  const open = state.open_tools.includes(id);
  if (!done) {
    return open
      ? [state, []]
      : [{ ...state, open_tools: [...state.open_tools, id] }, [toolStart(item, id)]];
  }
  const exit = asNumber(item["exit_code"]);
  const end: HarnessEvent = {
    type: "tool_end",
    id,
    output: asText(item["aggregated_output"]) ?? "",
    failed: item["status"] !== "completed" || (exit !== undefined && exit !== 0),
    ...(exit === undefined ? {} : { exit_code: exit }),
  };
  const rest = state.open_tools.filter((tool) => tool !== id);
  return [{ ...state, open_tools: rest }, open ? [end] : [toolStart(item, id), end]];
};

// An error item is a warning codex keeps going after (model metadata, a shortened skill list),
// whether it comes before or after `turn.started`; only `turn.failed` ends a turn as failed.
const itemStep = (state: Codex, item: Frame, done: boolean): Step<Codex> => {
  const id = asText(item["id"]) ?? "item";
  switch (item["type"]) {
    case "command_execution":
      return commandItem(state, item, id, done);
    case "agent_message": {
      const text = asText(item["text"]) ?? "";
      if (!done || text === "") return [state, []];
      const lead = state.messages.length === 0 ? "" : "\n\n";
      return [
        { ...state, messages: [...state.messages, text] },
        [{ type: "text", text: `${lead}${text}` }],
      ];
    }
    case "reasoning": {
      const text = asText(item["text"]) ?? "";
      return done && text !== "" ? [state, [{ type: "thinking", text }]] : [state, []];
    }
    case "error": {
      const text = asText(item["message"]) ?? "";
      return done
        ? [{ ...state, errors: [...state.errors, text] }, [{ type: "notice", text }]]
        : [state, []];
    }
    default:
      return [state, []];
  }
};

export const reduce = (state: Codex, frame: Frame): Step<Codex> => {
  const item = frame["item"];
  switch (frame["type"]) {
    case "thread.started": {
      const thread_id = asText(frame["thread_id"]);
      return [thread_id === undefined ? state : { ...state, thread_id }, []];
    }
    case "item.started":
      return isRecord(item) ? itemStep(state, item, false) : [state, []];
    case "item.completed":
      return isRecord(item) ? itemStep(state, item, true) : [state, []];
    case "error": {
      const text = asText(frame["message"]) ?? "";
      return [{ ...state, errors: [...state.errors, text] }, [{ type: "notice", text }]];
    }
    case "turn.completed": {
      const usage = usageOf(frame["usage"]);
      const done: Codex = { ...state, completed: true, ...(usage === undefined ? {} : { usage }) };
      return [done, usage === undefined ? [] : [{ type: "usage", usage }]];
    }
    case "turn.failed": {
      const error = isRecord(frame["error"]) ? asText(frame["error"]["message"]) : undefined;
      return [{ ...state, failed: error ?? "codex reported turn.failed without a message" }, []];
    }
    default:
      return [state, []];
  }
};

const failureText = (state: Codex, exit: string, stderr: string): string => {
  const tail = stderr.trim().slice(-STDERR_TAIL);
  const told = [...state.errors, ...(tail === "" ? [] : [tail])].join("\n");
  return told === "" ? `codex exited with ${exit} before the turn completed` : told;
};

// The answer is codex's last agent message; with a schema it is the structured output as well.
export const outcomeFor =
  (structured: boolean) =>
  (state: Codex, exit_code: number | null, signal: string | null, stderr: string): TurnOutcome => {
    const response = state.messages.at(-1) ?? "";
    const base = {
      response,
      ...(state.usage === undefined ? {} : { usage: state.usage }),
      ...(exit_code === null ? {} : { exit_code }),
    };
    if (state.failed !== undefined) {
      return { ...base, status: "error", harness_status: "turn.failed", error: state.failed };
    }
    if (!state.completed) {
      const error = failureText(state, String(exit_code ?? signal), stderr);
      return { ...base, status: "error", error };
    }
    if (!structured) return { ...base, status: "success", harness_status: "turn.completed" };
    const parsed = parseAnswer(response);
    return "value" in parsed
      ? {
          ...base,
          status: "success",
          harness_status: "turn.completed",
          structured_output: parsed.value,
        }
      : { ...base, status: "error", harness_status: "turn.completed", error: parsed.error };
  };
