import type { HarnessEvent, Usage } from "../../driver-kit/contract.ts";
import type { Frame, Step } from "../../driver-kit/specs.ts";
import { asNumber, asText, isRecord } from "../../core/disk/files.ts";
import { childFrame, collabRows, rowEvents } from "./subagents.ts";

// The app server's notifications folded into one turn. A shared server sends every thread's
// notifications to every client that loaded it, so frames for another thread or turn are skipped.

export type TurnEnd = "completed" | "interrupted" | "failed";

type Message = { readonly id?: string; readonly text: string; readonly final: boolean };

export type CodexTurn = {
  /** The id of the `turn/start` request; its reply names the turn. */
  readonly request: string;
  readonly thread_id: string;
  readonly turn_id?: string;
  readonly messages: readonly Message[];
  /** Server errors the turn will not retry; they explain a turn that failed. */
  readonly errors: readonly string[];
  readonly open_tools: readonly string[];
  /** Ids of completed items, so a recovered snapshot and the live frames after it count once. */
  readonly completed_items: readonly string[];
  /** This thread's turn frames that came before the reply naming our turn. */
  readonly held: readonly Frame[];
  /** The child threads the parent's collab tool calls named: their frames are the children's. */
  readonly children: readonly string[];
  readonly usage?: Usage;
  readonly end?: TurnEnd;
  readonly failure?: string;
};

export const turnState = (request: string, thread_id: string, turn_id?: string): CodexTurn => ({
  request,
  thread_id,
  ...(turn_id === undefined ? {} : { turn_id }),
  messages: [],
  errors: [],
  open_tools: [],
  completed_items: [],
  held: [],
  children: [],
});

const field = (frame: Frame, key: string): Frame => {
  const value = frame[key];
  return isRecord(value) ? value : {};
};

// `last` is one model call; a turn with tool calls makes several, so the turn's usage is their sum.
const addUsage = (sum: Usage | undefined, last: Frame): Usage => {
  const input_tokens = asNumber(last["inputTokens"]) ?? 0;
  const output_tokens = asNumber(last["outputTokens"]) ?? 0;
  const add = (a: number | undefined, b: number): number => (a ?? 0) + b;
  return {
    input_tokens: add(sum?.input_tokens, input_tokens),
    output_tokens: add(sum?.output_tokens, output_tokens),
    thinking_tokens: add(sum?.thinking_tokens, asNumber(last["reasoningOutputTokens"]) ?? 0),
    cache_read_tokens: add(sum?.cache_read_tokens, asNumber(last["cachedInputTokens"]) ?? 0),
    cache_write_tokens: add(sum?.cache_write_tokens, asNumber(last["cacheWriteInputTokens"]) ?? 0),
    total_tokens: add(sum?.total_tokens, asNumber(last["totalTokens"]) ?? 0),
  };
};

export const toolName = (item: Frame): string | undefined => {
  switch (item["type"]) {
    case "commandExecution":
      return "shell";
    case "fileChange":
      return "apply_patch";
    case "mcpToolCall":
      return `${asText(item["server"]) ?? "mcp"}.${asText(item["tool"]) ?? "tool"}`;
    default:
      return undefined;
  }
};

const toolInput = (item: Frame): unknown => {
  if (item["type"] === "commandExecution") return { command: asText(item["command"]) ?? "" };
  if (item["type"] === "fileChange") return { changes: item["changes"] };
  return item["arguments"];
};

const toolOutput = (item: Frame): string => {
  if (item["type"] === "commandExecution") return asText(item["aggregatedOutput"]) ?? "";
  const result = item["type"] === "mcpToolCall" ? (item["result"] ?? item["error"]) : undefined;
  return result === undefined || result === null ? "" : JSON.stringify(result);
};

const exitOf = (item: Frame): { readonly exit_code?: number } => {
  const exit_code = asNumber(item["exitCode"]);
  return exit_code === undefined ? {} : { exit_code };
};

const toolFailed = (item: Frame): boolean => {
  const exit = asNumber(item["exitCode"]);
  return item["status"] !== "completed" || (exit !== undefined && exit !== 0);
};

const toolStep = (state: CodexTurn, item: Frame, name: string, done: boolean): Step<CodexTurn> => {
  const id = asText(item["id"]) ?? "item";
  const open = state.open_tools.includes(id);
  const start: HarnessEvent = { type: "tool_start", id, name, input: toolInput(item) };
  if (!done) {
    return open ? [state, []] : [{ ...state, open_tools: [...state.open_tools, id] }, [start]];
  }
  const end: HarnessEvent = {
    type: "tool_end",
    id,
    output: toolOutput(item),
    failed: toolFailed(item),
    ...exitOf(item),
  };
  const rest = state.open_tools.filter((tool) => tool !== id);
  return [{ ...state, open_tools: rest }, open ? [end] : [start, end]];
};

/** One item as `item/started` (done false) or `item/completed` (done true) reports it. */
export const itemStep = (state: CodexTurn, item: Frame, done: boolean): Step<CodexTurn> => {
  const rows = collabRows(item);
  if (rows.length > 0) {
    const named = rows.map((row) => row.thread).filter((child) => !state.children.includes(child));
    return [{ ...state, children: [...state.children, ...named] }, rowEvents(rows)];
  }
  const id = asText(item["id"]);
  if (done && id !== undefined) {
    // Seen complete already, from a listed turn or a terminal frame: a message keeps its newest
    // text, said once; anything else is not counted twice.
    if (state.completed_items.includes(id)) return [revised(state, id, item), []];
    return itemDone({ ...state, completed_items: [...state.completed_items, id] }, item);
  }
  return itemDone(state, item, done);
};

// A message seen again keeps its newest text and phase; one first seen empty is added once it has
// text. Other items are not counted twice.
const revised = (state: CodexTurn, id: string, item: Frame): CodexTurn => {
  const text = asText(item["text"]) ?? "";
  if (item["type"] !== "agentMessage" || text === "") return state;
  const message: Message = { id, text, final: item["phase"] !== "commentary" };
  const at = state.messages.findIndex((each) => each.id === id);
  if (at === -1) return { ...state, messages: [...state.messages, message] };
  return {
    ...state,
    messages: state.messages.map((each, index) => (index === at ? message : each)),
  };
};

// The terminal frame's own order decides which message came last: the messages it lists follow
// every message it does not, in its order, so its last final message is the answer.
const inTerminalOrder = (state: CodexTurn, items: readonly Frame[]): CodexTurn => {
  const listed = items.flatMap((item) => {
    const id = asText(item["id"]);
    return item["type"] === "agentMessage" && id !== undefined ? [id] : [];
  });
  if (listed.length === 0) return state;
  const byId = new Map(
    state.messages.flatMap((message) =>
      message.id === undefined ? [] : [[message.id, message] as const],
    ),
  );
  const unlisted = state.messages.filter(
    (message) => message.id === undefined || !listed.includes(message.id),
  );
  const ordered = listed.flatMap((id) => byId.get(id) ?? []);
  return { ...state, messages: [...unlisted, ...ordered] };
};

const itemDone = (state: CodexTurn, item: Frame, done = true): Step<CodexTurn> => {
  const tool = toolName(item);
  if (tool !== undefined) return toolStep(state, item, tool, done);
  if (!done) return [state, []];
  switch (item["type"]) {
    case "agentMessage": {
      const text = asText(item["text"]) ?? "";
      if (text === "") return [state, []];
      const lead = state.messages.length === 0 ? "" : "\n\n";
      const id = asText(item["id"]);
      const message = {
        ...(id === undefined ? {} : { id }),
        text,
        final: item["phase"] !== "commentary",
      };
      return [
        { ...state, messages: [...state.messages, message] },
        [{ type: "text", text: `${lead}${text}` }],
      ];
    }
    case "reasoning": {
      const parts = [item["summary"], item["content"]].flatMap((list) =>
        Array.isArray(list) ? list.filter((part) => typeof part === "string") : [],
      );
      const text = parts.join("\n");
      return text === "" ? [state, []] : [state, [{ type: "thinking", text }]];
    }
    default:
      return [state, []];
  }
};

export const ended = (state: CodexTurn, turn: Frame): CodexTurn => {
  const status = turn["status"];
  const end: TurnEnd =
    status === "completed" || status === "interrupted" || status === "failed" ? status : "failed";
  const told = asText(field(turn, "error")["message"]);
  const failure =
    end === "failed"
      ? (told ?? state.errors.at(-1) ?? "codex reported a failed turn without a message")
      : undefined;
  return { ...state, end, ...(failure === undefined ? {} : { failure }) };
};

const turnOf = (params: Frame): string | undefined =>
  asText(params["turnId"]) ?? asText(field(params, "turn")["id"]);

// Only the reply to our own `turn/start` says which turn is ours; the thread's turn frames that
// came first are held until then and replayed if they belong to it.
const reply = (state: CodexTurn, frame: Frame): Step<CodexTurn> => {
  const id = asText(field(field(frame, "result"), "turn")["id"]);
  if (id === undefined || state.turn_id !== undefined) return [state, []];
  const named: CodexTurn = { ...state, turn_id: id, held: [] };
  return state.held.reduce<Step<CodexTurn>>(
    ([folded, events], held) => {
      const [next, more] = reduce(folded, held);
      return [next, [...events, ...more]];
    },
    [named, []],
  );
};

const notified = (state: CodexTurn, method: unknown, params: Frame): Step<CodexTurn> => {
  switch (method) {
    case "item/started":
      return itemStep(state, field(params, "item"), false);
    case "item/completed":
      return itemStep(state, field(params, "item"), true);
    case "thread/tokenUsage/updated":
      return [
        { ...state, usage: addUsage(state.usage, field(field(params, "tokenUsage"), "last")) },
        [],
      ];
    case "error": {
      const text = asText(field(params, "error")["message"]) ?? "codex reported an error";
      if (params["willRetry"] === true)
        return [state, [{ type: "notice", text: `${text} (retrying)` }]];
      return [{ ...state, errors: [...state.errors, text] }, [{ type: "notice", text }]];
    }
    case "turn/completed": {
      // The terminal frame lists the turn's items: one whose completion was missed still counts.
      const turn = field(params, "turn");
      const items = Array.isArray(turn["items"]) ? turn["items"].filter(isRecord) : [];
      const [folded, said] = items.reduce<Step<CodexTurn>>(
        ([each, events], item) => {
          const [next, more] = itemStep(each, item, true);
          return [next, [...events, ...more]];
        },
        [state, []],
      );
      const done = ended(inTerminalOrder(folded, items), turn);
      const usage = done.usage;
      return [done, usage === undefined ? said : [...said, { type: "usage", usage }]];
    }
    default:
      return [state, []];
  }
};

// JSON-RPC ids may be numbers or strings, so a reply is matched by its id's text.
export function reduce(state: CodexTurn, frame: Frame): Step<CodexTurn> {
  if (frame["method"] === undefined) {
    return String(frame["id"]) === state.request ? reply(state, frame) : [state, []];
  }
  const params = field(frame, "params");
  const child = asText(params["threadId"]);
  if (frame["id"] === undefined && child !== undefined && state.children.includes(child))
    return [state, childFrame(frame["method"], params, child)];
  if (frame["id"] !== undefined || params["threadId"] !== state.thread_id) return [state, []];
  const turn = turnOf(params);
  if (turn === undefined) return [state, []];
  if (state.turn_id === undefined) return [{ ...state, held: [...state.held, frame] }, []];
  return turn === state.turn_id ? notified(state, frame["method"], params) : [state, []];
}
