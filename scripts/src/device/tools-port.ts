import { LEVELS, PRESETS, type Level, type Preset } from "../driver-kit/capabilities.ts";
import { asNumber, asText, isRecord, type Json } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import { extractPayload, refusalFromTool } from "./tools-answer.ts";
import type { ThreadStatus } from "../core/views/views.ts";

/** What an eval cell's `tool.thread_*` call returns: parsed at the boundary from `details.result` or `text`. */
export type ToolAnswer = {
  readonly text?: string | undefined;
  readonly details?: unknown;
};

export type ToolCall = (args: Readonly<Record<string, unknown>>) => Promise<ToolAnswer>;

/**
 * The caller's thread-tool port (the eval cell's `tool` object). When passed to
 * `connect({ tools })`, `omo` threads run through these calls in the caller's process instead of
 * spawning the relay CLI.
 */
export type ThreadTools = {
  /** Receiver-bound operation. Match device and whole thread ID by equality at dispatch;
   * a supplied turn_id must also match atomically. Never interpret thread as a title. */
  readonly callById?: ToolCall;
  readonly thread_create: ToolCall;
  readonly thread_send: ToolCall;
  readonly thread_read: ToolCall;
  readonly thread_interrupt: ToolCall;
  readonly thread_close: ToolCall;
  readonly thread_list: ToolCall;
  readonly thread_set_model?: ToolCall;
  readonly thread_set_reasoning?: ToolCall;
  readonly thread_rename?: ToolCall;
  /** threads.messages (omo PR 15924): the newest messages within a byte budget, no read window. */
  readonly thread_messages?: ToolCall;
};

/** Arguments to pass to `tool.monitor(...)` to be woken by an `omo` thread. */
export type ToolsMonitor = {
  readonly type: "rpc";
  readonly target: string;
};

export type ToolsReceipt = {
  readonly address: string;
  readonly transport: "tools";
  readonly thread: string;
  readonly device: string;
  readonly monitor: ToolsMonitor;
  readonly turn_id?: string;
  readonly delivery?: string;
  readonly status?: "pending";
  /** What omo said of a first prompt it refused or could not confirm. */
  readonly error?: { readonly code: string; readonly message: string };
  /** omo's recovery for that prompt (a read, then a send to the created thread). */
  readonly next_action?: string;
};

export type ToolsThreadView = {
  readonly thread: string;
  readonly name: string;
  readonly alias?: string;
  readonly harness: "omo";
  readonly status: ThreadStatus;
  readonly device: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly reasoning?: Level;
  readonly permission_preset?: Preset;
  readonly created_at?: string;
  readonly updated_at?: string;
};

export type ToolsCreated = {
  readonly transport: "tools";
  readonly device: string;
  readonly pointer: string;
  /** The create's key, generated when the caller gave none: repeating it never opens another thread. */
  readonly idempotency_key: string;
  readonly thread: ToolsThreadView;
  readonly monitor: ToolsMonitor;
  readonly prompt?: ToolsReceipt;
};

export type ToolsItem = {
  readonly seq?: number;
  readonly role: string;
  readonly content: string;
  readonly name?: string;
};

export type ToolsRead = {
  readonly address: string;
  readonly transport: "tools";
  readonly device: string;
  readonly thread: string;
  readonly items: readonly ToolsItem[];
  readonly truncated: boolean;
  readonly next_cursor?: string;
  readonly wait?: { readonly waited_ms?: number; readonly ended?: boolean };
};

export type ToolsInterrupted = {
  readonly transport: "tools";
  readonly device: string;
  readonly thread: string;
  readonly interrupted: boolean;
  readonly turn_id?: string;
};

export type ToolsClosed = {
  readonly transport: "tools";
  readonly device: string;
  readonly thread: string;
  readonly closed: boolean;
  readonly reason: "closed" | "already_closed" | "turn_running";
  readonly canceled_turns?: readonly string[];
};

export type ToolsUpdated = {
  readonly transport: "tools";
  readonly device: string;
  readonly thread: ToolsThreadView;
};

/**
 * Whether the port offers `callById`. Asked with `in`, never by reading it: omo's eval `tool` is a
 * proxy that reads a function for every name, and reports none to `in`.
 */
export const bindsById = (tools: ThreadTools | undefined): boolean =>
  tools !== undefined && "callById" in tools && typeof tools.callById === "function";

export const requireTools = (tools: ThreadTools | undefined): ThreadTools => {
  if (tools !== undefined) return tools;
  throw new Refusal(
    "unsupported",
    "This omo thread uses the caller's thread tools, which were not passed to connect({ tools }).",
    {
      next_action: "Pass the eval cell's tool object to connect({ tools }).",
      details: { reason: "tools_missing" },
    },
  );
};

export const invokeTool = async (
  tools: ThreadTools | undefined,
  op: keyof ThreadTools,
  args: Readonly<Record<string, unknown>>,
): Promise<Json> => {
  const port = requireTools(tools);
  const fn = port[op];
  if (fn === undefined) {
    throw new Refusal("unsupported", `The caller's tools do not provide ${op}.`, {
      next_action: `Provide ${op} on connect({ tools }), or omit tools to use the CLI relay.`,
      details: { op, reason: "tools_missing" },
    });
  }
  // A tools call that rejects (its answer stream cut) told nothing of what it did.
  const raw = await fn.call(port, args).catch((error: unknown) => {
    if (error instanceof Refusal) throw error;
    const said = error instanceof Error ? error.message : String(error);
    throw new Refusal("harness_unavailable", `tools.${op} gave no answer: ${said}`, {
      details: { op },
    });
  });
  const payload = extractPayload(raw);
  if (payload === undefined) {
    throw new Refusal("harness_unavailable", `tools.${op} answered an unreadable result.`, {
      details: { op },
    });
  }
  if (payload["kind"] === "ok") return payload;
  if (payload["kind"] === "error") throw refusalFromTool(op, payload);
  throw new Refusal(
    "harness_unavailable",
    `tools.${op} answered unexpected kind ${String(payload["kind"])}.`,
    { details: { op } },
  );
};

/**
 * A listed or returned thread's status. omo names the run state in `state` (`running`, `idle`,
 * `inactive`, `archived`) and its liveness in `status` (`live`, `resumable`), so `state` wins.
 */
export const statusFromTool = (row: Json): ThreadStatus => {
  const raw = row["state"] ?? row["status"];
  if (raw === "running" || raw === "archived") return raw;
  return "idle";
};

/** A listed thread's status for a fleet row, where a resumable thread with nothing running is `inactive`. */
export const listedStatus = (row: Json): ThreadStatus | "inactive" =>
  row["state"] === "inactive" ? "inactive" : statusFromTool(row);

/** A thread's model as text: omo lists it as `{ provider, id }`, tools may answer a string. */
export const modelFromTool = (value: unknown): string | undefined => {
  if (!isRecord(value)) return asText(value);
  const provider = asText(value["provider"]);
  const id = asText(value["id"]);
  if (id === undefined) return undefined;
  return provider === undefined ? id : `${provider}/${id}`;
};

export const deliveryOf = (
  payload: Json,
): Pick<ToolsReceipt, "turn_id" | "delivery" | "status"> => {
  const source = isRecord(payload["prompt"]) ? payload["prompt"] : payload;
  const raw = source["delivery"];
  const delivery =
    asText(raw) ?? (isRecord(raw) ? (asText(raw["kind"]) ?? asText(raw["delivery"])) : undefined);
  const turn_id = asText(source["turn_id"]) ?? (isRecord(raw) ? asText(raw["turn_id"]) : undefined);
  return {
    ...(turn_id === undefined ? {} : { turn_id }),
    ...(delivery === undefined ? {} : { delivery }),
    ...(source["status"] === "pending" && { status: "pending" }),
  };
};

export const threadIdOf = (payload: Json): string | undefined =>
  asText(payload["thread"]) ??
  (isRecord(payload["thread"]) ? asText(payload["thread"]["thread"]) : undefined);

export const toolViewOf = (
  payload: Json,
  fallback: {
    readonly thread: string;
    readonly name: string;
    readonly device: string;
    readonly alias?: string;
  },
): ToolsThreadView => {
  const source = isRecord(payload["thread"]) ? payload["thread"] : payload;
  const name = asText(source["name"]);
  const alias = asText(source["alias"]) ?? fallback.alias;
  const cwd = asText(source["cwd"]);
  const model = modelFromTool(source["model"]);
  const reasoning = LEVELS.find((level) => level === source["reasoning"]);
  const permission_preset = PRESETS.find((preset) => preset === source["permission_preset"]);
  const created_at = asText(source["created_at"]);
  const updated_at = asText(source["updated_at"]);
  const status = statusFromTool(source);
  return {
    thread: asText(source["thread"]) ?? fallback.thread,
    name: name !== undefined && name !== "" ? name : fallback.name,
    harness: "omo",
    status,
    device: asText(source["device"]) ?? fallback.device,
    ...(alias === undefined ? {} : { alias }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(model === undefined ? {} : { model }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(permission_preset === undefined ? {} : { permission_preset }),
    ...(created_at === undefined ? {} : { created_at }),
    ...(updated_at === undefined ? {} : { updated_at }),
  };
};

export const toolItemOf = (value: unknown): ToolsItem | undefined => {
  if (!isRecord(value)) return undefined;
  const role = asText(value["role"]);
  const rawContent = value["content"];
  const content =
    typeof rawContent === "string"
      ? rawContent
      : rawContent === undefined
        ? undefined
        : JSON.stringify(rawContent);
  if (role === undefined || content === undefined) return undefined;
  const seq = asNumber(value["seq"]);
  const name = asText(value["name"]);
  return {
    role,
    content,
    ...(seq === undefined ? {} : { seq }),
    ...(name === undefined ? {} : { name }),
  };
};
