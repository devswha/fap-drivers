import type { HarnessEvent } from "../../driver-kit/contract.ts";
import { asText, isRecord, type Json } from "../../core/disk/files.ts";

// T3 Code's activity items (user_message, assistant_message, reasoning, command_execution,
// dynamic_tool, todo_list, checkpoint, run_interrupt_request, measured on 0.1.13) folded into the
// events a caller reads. T3 hands assistant text as whole items, never as deltas, so each message
// is one text event; a tool is started the first time it is seen and ended once it settles.

export type Folded = {
  readonly messages: readonly string[];
  /** Tools started and not yet ended, by item id. */
  readonly open: readonly string[];
  /** Tools already ended, so a later copy of the same item says nothing. */
  readonly closed: readonly string[];
  /** T3's own failure messages (`error` items), which explain a failed run. */
  readonly errors: readonly string[];
};

export const FOLDED: Folded = { messages: [], open: [], closed: [], errors: [] };

const TOOLS = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
]);

const SETTLED = new Set(["completed", "failed", "cancelled", "interrupted", "declined"]);

export type ItemFrame = {
  readonly itemId: string;
  readonly type: string;
  readonly status: string;
  readonly title: string | null;
  readonly text: string | null;
};

export const itemOf = (value: unknown): ItemFrame | undefined => {
  if (!isRecord(value)) return undefined;
  const itemId = asText(value["itemId"]);
  const type = asText(value["type"]);
  const status = asText(value["status"]);
  if (itemId === undefined || type === undefined || status === undefined) return undefined;
  return {
    itemId,
    type,
    status,
    title: asText(value["title"]) ?? null,
    text: asText(value["text"]) ?? null,
  };
};

const parsed = (text: string): Json | undefined => {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

const toolOf = (
  item: ItemFrame,
): { readonly name: string; readonly input: unknown; readonly output: string } => {
  const text = item.text ?? "";
  if (item.type === "command_execution") {
    const [command = "", ...rest] = text.split("\n");
    return {
      name: "shell",
      input: { command: command.replace(/^\$\s*/, "") },
      output: rest.join("\n"),
    };
  }
  if (item.type === "file_change") {
    const [path = "", ...rest] = text.split("\n");
    return { name: "edit", input: { path }, output: rest.join("\n") };
  }
  const json = parsed(text);
  const output = json?.["output"];
  return {
    name: asText(json?.["toolName"]) ?? item.title ?? item.type,
    input: json?.["input"],
    output:
      typeof output === "string" ? output : output === undefined ? "" : JSON.stringify(output),
  };
};

const toolStep = (state: Folded, item: ItemFrame): readonly [Folded, HarnessEvent[]] => {
  if (state.closed.includes(item.itemId)) return [state, []];
  const tool = toolOf(item);
  const started: HarnessEvent[] = state.open.includes(item.itemId)
    ? []
    : [{ type: "tool_start", id: item.itemId, name: tool.name, input: tool.input }];
  if (!SETTLED.has(item.status)) {
    return [{ ...state, open: [...state.open, item.itemId] }, started];
  }
  const ended: HarnessEvent = {
    type: "tool_end",
    id: item.itemId,
    output: tool.output,
    failed: item.status !== "completed",
  };
  return [
    {
      ...state,
      open: state.open.filter((id) => id !== item.itemId),
      closed: [...state.closed, item.itemId],
    },
    [...started, ended],
  ];
};

const PLAN_LINE = /^\[([a-z_]+)\]\s+(.*)$/;
const PLAN_STATUSES = ["pending", "in_progress", "completed"];

const planOf = (item: ItemFrame): HarnessEvent => ({
  type: "vocabulary",
  event: {
    kind: "plan",
    plan_id: item.itemId,
    entries: (item.text ?? "").split("\n").flatMap((line) => {
      const match = PLAN_LINE.exec(line.trim());
      if (match === null) return [];
      const status = PLAN_STATUSES.includes(match[1] ?? "") ? (match[1] ?? "pending") : "pending";
      return [{ content: match[2] ?? "", status, priority: "medium" }];
    }),
  },
});

/** The events one item says, and the fold after it. */
export const foldItem = (state: Folded, item: ItemFrame): readonly [Folded, HarnessEvent[]] => {
  const settled = SETTLED.has(item.status);
  switch (item.type) {
    case "assistant_message": {
      const text = item.text ?? "";
      if (!settled || text === "") return [state, []];
      const lead = state.messages.length === 0 ? "" : "\n\n";
      return [
        { ...state, messages: [...state.messages, text] },
        [{ type: "text", text: `${lead}${text}` }],
      ];
    }
    case "reasoning":
      return settled && (item.text ?? "") !== ""
        ? [state, [{ type: "thinking", text: item.text ?? "" }]]
        : [state, []];
    case "error": {
      const text = item.text ?? "T3 Code reported an error";
      return settled
        ? [{ ...state, errors: [...state.errors, text] }, [{ type: "notice", text }]]
        : [state, []];
    }
    case "todo_list":
      return [state, [planOf(item)]];
    case "run_interrupt_request":
      return settled
        ? [state, [{ type: "notice", text: item.text ?? "T3 Code stopped the run" }]]
        : [state, []];
    default:
      return TOOLS.has(item.type) ? toolStep(state, item) : [state, []];
  }
};
