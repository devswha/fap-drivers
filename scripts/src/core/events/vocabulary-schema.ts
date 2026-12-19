import { s, type Infer, type Schema, type Shape } from "../../../vendor/surface/index.ts";
import { APPROVAL_KINDS } from "../../driver-kit/approvals.ts";
import type { ContentBlock } from "../content/content.ts";
import { SUBAGENT_STATES } from "./subagent.ts";
import type { Json } from "../disk/files.ts";
import type { Role, ToolCallContent, ToolCallStatus, VocabularyBody } from "./vocabulary.ts";

// The entity vocabulary (core/events/vocabulary.ts) as JSON Schema, one schema per kind, so the shapes
// the host writes can be published (tools/render-events-schema.ts writes FAP's schema/events.json).
// Until the types in vocabulary.ts are derived from these schemas, `drift` below fails the
// typecheck when a kind or a field name differs between the two, and `written` when a value the
// host may write would not fit its schema.

const ROLES = ["user", "assistant", "thought", "system"] as const;
const TOOL_CALL_STATUSES = [
  "pending",
  "in_progress",
  "paused",
  "completed",
  "failed",
  "cancelled",
] as const;
// A status the agent added is kept, `_`-prefixed, beside the known ones.
const toolStatus = s.json<ToolCallStatus>({
  anyOf: [{ enum: [...TOOL_CALL_STATUSES] }, { type: "string", pattern: "^_" }],
  description: "One of the known statuses, or one the agent added, _-prefixed.",
});
const OUTCOMES = ["answered", "declined", "cancelled", "timed_out", "auto"] as const;

const json = s.json<Json>({ type: "object" });
const anyJson = s.unknown();
const block = s.json<ContentBlock>({
  type: "object",
  required: ["type"],
  properties: { type: { type: "string" } },
  description: "A content block: text, image, audio, resource_link, resource or _-prefixed.",
});
const toolContent = s.json<ToolCallContent>({
  type: "object",
  required: ["type"],
  properties: { type: { type: "string" } },
  description: "A tool call's content: content, diff, terminal, thread or _-prefixed.",
});
const text = s.string();
const count = s.number();
const opt = s.optional;

const kind = <const K extends string, const P extends Shape>(name: K, fields: P) =>
  s.object({ kind: s.enum([name]), _meta: opt(json), ...fields });

/** A kind whose fields are open: the agent's own details, passed on whole. */
const open = <const K extends string>(name: K, required: Readonly<Record<string, JsonType>>) =>
  s.json<{ readonly kind: K; readonly _meta?: Json } & Readonly<Record<string, unknown>>>({
    type: "object",
    required: ["kind", ...Object.keys(required)],
    properties: {
      kind: { type: "string", enum: [name] },
      _meta: { type: "object" },
      ...Object.fromEntries(Object.entries(required).map(([field, type]) => [field, { type }])),
    },
  });
type JsonType = "string" | "number" | "object";

export const KIND_SCHEMAS = [
  kind("message", {
    message_id: text,
    role: s.enum(ROLES),
    content: opt(s.array(block)),
    name: opt(text),
  }),
  kind("message_chunk", { message_id: text, role: s.enum(ROLES), content: block }),
  kind("peer_message", {
    message_id: text,
    sender: opt(text),
    recipient: opt(text),
    sender_message_id: opt(text),
    recipient_message_id: opt(text),
    content: opt(s.array(block)),
  }),
  kind("peer_message_chunk", { message_id: text, content: block }),
  kind("tool_call", {
    tool_call_id: text,
    name: opt(text),
    title: opt(text),
    tool_kind: opt(text),
    status: opt(toolStatus),
    agent_status: opt(text),
    content: opt(s.array(toolContent)),
    locations: opt(s.array(json)),
    raw_input: opt(anyJson),
    raw_output: opt(anyJson),
    parent_tool_call_id: opt(text),
    capabilities: opt(json),
  }),
  kind("tool_call_chunk", { tool_call_id: text, content: toolContent }),
  kind("terminal", {
    terminal_id: text,
    command: opt(text),
    cwd: opt(text),
    output: opt(text),
    exit_status: opt(
      s.json<{ readonly exit_code?: number | null; readonly signal?: string | null }>({
        type: "object",
        properties: {
          exit_code: { type: ["number", "null"] },
          signal: { type: ["string", "null"] },
        },
        additionalProperties: false,
      }),
    ),
    size: opt(s.object({ cols: count, rows: count })),
    truncated: opt(s.boolean()),
    capabilities: opt(json),
  }),
  kind("terminal_chunk", {
    terminal_id: text,
    data: s.string({ description: "Base64 bytes, appended to the terminal's output." }),
  }),
  kind("plan", {
    plan_id: text,
    entries: opt(s.array(json)),
    markdown: opt(text),
    path: opt(text),
    plan_meta: opt(json),
  }),
  kind("plan_removed", { plan_id: text }),
  kind("state", {
    state: text,
    stop_reason: opt(text),
    background: opt(s.array(json)),
    usage: opt(json),
    error: opt(json),
  }),
  open("info", {}),
  kind("usage", {
    input_tokens: opt(count),
    output_tokens: opt(count),
    thinking_tokens: opt(count),
    cache_read_tokens: opt(count),
    cache_write_tokens: opt(count),
    total_tokens: opt(count),
    context_used: opt(count),
    context_size: opt(count),
    cost: opt(
      s.json<{ readonly amount: number; readonly currency: string; readonly _meta?: Json }>({
        type: "object",
        required: ["amount", "currency"],
        properties: {
          amount: { type: "number" },
          currency: { type: "string" },
          _meta: { type: "object" },
        },
        additionalProperties: false,
      }),
    ),
  }),
  kind("notice", {
    severity: s.enum(["info", "warning", "error"]),
    title: text,
    description: opt(text),
  }),
  kind("config", { options: s.array(json) }),
  kind("commands", { commands: s.array(json) }),
  kind("compaction", {
    compaction_id: text,
    status: opt(text),
    summary: opt(text),
    error: opt(text),
    tokens_before: opt(count),
    tokens_after: opt(count),
    trigger: opt(text),
    reason: opt(text),
  }),
  kind("compaction_chunk", { compaction_id: text, content: block }),
  kind("subagent", {
    thread: text,
    parent_turn_id: opt(text),
    tool_call_id: opt(text),
    native_id: opt(text),
    title: opt(text),
    description: opt(text),
    agent_type: opt(text),
    cwd: opt(text),
    additional_directories: opt(s.array(text)),
    state: opt(s.enum(SUBAGENT_STATES)),
    state_snapshot: opt(json),
    request_id: opt(text),
    orphaned: opt(s.boolean()),
    capabilities: opt(
      s.json<{ readonly cancel?: Json; readonly message?: Json; readonly _meta?: Json }>({
        type: "object",
        properties: {
          cancel: { type: "object" },
          message: { type: "object" },
          _meta: { type: "object" },
        },
        additionalProperties: false,
      }),
    ),
  }),
  kind("request", {
    request_id: text,
    request_kind: text,
    approval_kind: opt(s.enum(APPROVAL_KINDS)),
    title: text,
    description: opt(text),
    subject: opt(json),
    options: opt(s.array(json)),
    schema: opt(json),
    url: opt(text),
    digest: opt(text),
    unshowable: opt(
      s.json<{ readonly path: string; readonly reason: string }>({
        type: "object",
        required: ["path", "reason"],
        properties: { path: { type: "string" }, reason: { type: "string" } },
        additionalProperties: false,
      }),
    ),
    blocking: s.boolean(),
    deadline: opt(text),
    fallback: opt(json),
  }),
  kind("request_resolved", {
    request_id: text,
    outcome: s.enum(OUTCOMES),
    answer: opt(anyJson),
    by: opt(json),
  }),
  kind("replay_complete", {}),
  kind("other", { update: opt(json), event: opt(json) }),
] as const;

type SchemaBody = Infer<(typeof KIND_SCHEMAS)[number]>;

// The checks. `Same` holds when two types accept each other; `Fields` is the field names of one
// kind. A difference in kinds, roles, statuses or any kind's field names makes `drift` false;
// `written` and `read` hold the values both ways, for every kind whose fields are not open.
export type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
export type Fields<U, K> = U extends { readonly kind: K } ? keyof U : never;
type Drift = {
  readonly [K in VocabularyBody["kind"]]: Same<Fields<VocabularyBody, K>, Fields<SchemaBody, K>>;
};
const drift: {
  readonly kinds: Same<VocabularyBody["kind"], SchemaBody["kind"]>;
  readonly roles: Same<Role, (typeof ROLES)[number]>;
  readonly statuses: Same<ToolCallStatus, (typeof TOOL_CALL_STATUSES)[number] | `_${string}`>;
  readonly fields: Same<Drift[keyof Drift], true>;
} = { kinds: true, roles: true, statuses: true, fields: true };
const written = (body: VocabularyBody): SchemaBody => body;
type Defined<T> = T extends unknown ? { readonly [K in keyof T]: Exclude<T[K], undefined> } : never;
type Closed = Exclude<SchemaBody, { readonly kind: "info" }>;
const read = (body: Defined<Closed>): VocabularyBody => body;
export const CHECKED = { drift, written, read } as const;

export type KindSchema = Schema<SchemaBody>;
