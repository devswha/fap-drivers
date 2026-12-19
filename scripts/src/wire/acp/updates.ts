import { asText, isRecord, type Json } from "../../core/files.ts";
import type { ContentBlock } from "../../core/content.ts";
import type { Role, ToolCallStatus, VocabularyBody } from "../../core/vocabulary.ts";
import { blockToFap, fapObject } from "./names.ts";

// `session/update` to the entity vocabulary: every variant the pinned schema defines folds to one
// event, with FAP's names and its `_meta` kept, and a variant the host does not know is kept whole
// as `other`. v1's whole-plan `plan` carries no id, so it is the thread's one plan (`PLAN_ID`), and
// a message chunk without the agent's `messageId` joins the message the fold minted for that role.

export const PLAN_ID = "plan";

/** What the fold remembers between updates of one turn: the message each role is writing. */
export type Fold = {
  readonly mint: () => string;
  readonly messages: Map<Role, string>;
  /** The session's modes, to report `current_mode_update` as the `mode` option. */
  readonly modes?: readonly Json[];
  /** The session's whole current set of options, which every `config` event carries. */
  readonly options: { current: readonly Json[] };
};

export const newFold = (
  prefix: string,
  modes?: readonly Json[],
  options: { current: readonly Json[] } = { current: [] },
): Fold => {
  let minted = 0;
  return {
    mint: () => `${prefix}-${(minted += 1)}`,
    messages: new Map(),
    options,
    ...(modes === undefined ? {} : { modes }),
  };
};

const ROLES: Readonly<Record<string, Role>> = {
  user_message_chunk: "user",
  agent_message_chunk: "assistant",
  agent_thought_chunk: "thought",
};

export const metaOf = (update: Json): { readonly _meta?: Json } =>
  isRecord(update["_meta"]) ? { _meta: update["_meta"] } : {};

export const block = (value: unknown): ContentBlock => {
  const fields = isRecord(value) ? blockToFap(value) : {};
  return { ...fields, type: asText(fields["type"]) ?? "_unknown" };
};

const chunk = (fold: Fold, role: Role, update: Json): VocabularyBody => {
  const named = asText(update["messageId"]);
  // A chunk from another role ends the message a role was writing.
  for (const other of fold.messages.keys()) if (other !== role) fold.messages.delete(other);
  const message_id = named ?? fold.messages.get(role) ?? fold.mint();
  fold.messages.set(role, message_id);
  return { kind: "message_chunk", message_id, role, content: block(update["content"]) };
};

const without = (fields: Json, ...names: readonly string[]): Json =>
  Object.fromEntries(Object.entries(fields).filter(([name]) => !names.includes(name)));

const STATUSES: readonly ToolCallStatus[] = [
  "pending",
  "in_progress",
  "paused",
  "completed",
  "failed",
  "cancelled",
];

// The vocabulary's statuses are a closed set: one the agent invents is kept, marked as its own.
const statusOf = (status: string): ToolCallStatus =>
  STATUSES.find((known) => known === status) ??
  (status.startsWith("_") ? `_${status.slice(1)}` : `_${status}`);

const toolCall = (update: Json): VocabularyBody => {
  const fields = fapObject(without(update, "sessionUpdate", "_meta"));
  const { kind: tool_kind, tool_call_id, status, ...rest } = fields;
  return {
    ...rest,
    kind: "tool_call",
    tool_call_id: asText(tool_call_id) ?? "tool",
    ...(typeof tool_kind === "string" ? { tool_kind } : {}),
    ...(typeof status === "string" ? { status: statusOf(status) } : {}),
    // A status of the agent's own keeps its spelling, since a bare and a _ value differ in ACP.
    ...(typeof status === "string" && !STATUSES.some((known) => known === status)
      ? { agent_status: status }
      : {}),
  };
};

const modeOption = (fold: Fold, current: unknown): Json => ({
  id: "mode",
  name: "Mode",
  category: "mode",
  type: "select",
  current_value: current,
  ...(fold.modes === undefined ? {} : { options: fold.modes.map((mode) => fapObject(mode)) }),
});

const rest = (update: Json, ...names: readonly string[]): Json =>
  fapObject(without(update, "sessionUpdate", "_meta", ...names));

// Each fold names the event kind it answers; `other` keeps the update whole.
const folds: Readonly<Record<string, (update: Json, fold: Fold) => VocabularyBody>> = {
  tool_call: toolCall,
  tool_call_update: toolCall,
  plan: (update) => ({ kind: "plan", plan_id: PLAN_ID, ...rest(update) }),
  plan_update: (update) => {
    const plan = isRecord(update["plan"]) ? fapObject(update["plan"]) : {};
    const { plan_id, _meta: inner, ...fields } = plan;
    return {
      ...fields,
      kind: "plan",
      plan_id: asText(plan_id) ?? PLAN_ID,
      ...(isRecord(inner) ? { plan_meta: inner } : {}),
    };
  },
  plan_removed: (update) => ({
    kind: "plan_removed",
    plan_id: asText(update["planId"]) ?? PLAN_ID,
  }),
  available_commands_update: (update) => ({
    kind: "commands",
    commands: Array.isArray(update["availableCommands"])
      ? update["availableCommands"].filter(isRecord).map(fapObject)
      : [],
  }),
  // A mode change is the `mode` option's new value within the whole set, as config_option_update is.
  current_mode_update: (update, fold) => {
    const mode = modeOption(fold, update["currentModeId"]);
    const others = fold.options.current.filter((option) => option["id"] !== "mode");
    fold.options.current = [...others, mode];
    return { kind: "config", options: fold.options.current };
  },
  config_option_update: (update, fold) => {
    fold.options.current = Array.isArray(update["configOptions"])
      ? update["configOptions"].filter(isRecord).map(fapObject)
      : [];
    return { kind: "config", options: fold.options.current };
  },
  session_info_update: (update) => ({ ...rest(update), kind: "info" }),
  usage_update: (update) => {
    const { used, size, cost } = rest(update);
    return {
      kind: "usage",
      ...(typeof used === "number" ? { context_used: used } : {}),
      ...(typeof size === "number" ? { context_size: size } : {}),
      ...(isRecord(cost) &&
      typeof cost["amount"] === "number" &&
      typeof cost["currency"] === "string"
        ? {
            cost: {
              amount: cost["amount"],
              currency: cost["currency"],
              ...(isRecord(cost["_meta"]) ? { _meta: cost["_meta"] } : {}),
            },
          }
        : {}),
    };
  },
  notice: (update) => {
    const severity = update["severity"];
    return {
      kind: "notice",
      severity: severity === "warning" || severity === "error" ? severity : "info",
      title: asText(update["title"]) ?? "",
      ...(typeof update["description"] === "string" ? { description: update["description"] } : {}),
    };
  },
  compaction_update: (update) => {
    const { compaction_id, ...fields } = rest(update);
    return { ...fields, kind: "compaction", compaction_id: asText(compaction_id) ?? "compaction" };
  },
  compaction_summary_chunk: (update) => ({
    kind: "compaction_chunk",
    compaction_id: asText(update["compactionId"]) ?? "compaction",
    content: block(update["content"]),
  }),
  subagent_update: (update) => {
    const { session_id, ...fields } = rest(update);
    return { ...fields, kind: "subagent", thread: asText(session_id) ?? "" };
  },
  session_message: (update) => {
    const { message_id, sender_session_id, recipient_session_id, content, ...fields } =
      rest(update);
    return {
      ...fields,
      kind: "peer_message",
      message_id: asText(message_id) ?? "",
      ...(typeof sender_session_id === "string" ? { sender: sender_session_id } : {}),
      ...(typeof recipient_session_id === "string" ? { recipient: recipient_session_id } : {}),
      ...(Array.isArray(content) ? { content: content.map(block) } : {}),
    };
  },
  session_message_chunk: (update) => ({
    kind: "peer_message_chunk",
    message_id: asText(update["messageId"]) ?? "",
    content: block(update["content"]),
  }),
};

/** The update a `session/update` notification of `session` carries, or undefined for any other frame. */
export const updateOf = (frame: Json, session: string | undefined): Json | undefined => {
  const params = frame["params"];
  if (frame["method"] !== "session/update" || !isRecord(params)) return undefined;
  if (session !== undefined && params["sessionId"] !== session) return undefined;
  return isRecord(params["update"]) ? params["update"] : undefined;
};

/** The event one `session/update` folds to: `update` is its `params.update`. */
export const foldUpdate = (update: Json, fold: Fold): VocabularyBody => {
  const variant = asText(update["sessionUpdate"]) ?? "";
  const role = ROLES[variant];
  if (role !== undefined) return { ...chunk(fold, role, update), ...metaOf(update) };
  // Anything but a message chunk ends the messages being written: the next chunk starts anew.
  fold.messages.clear();
  const known = Object.hasOwn(folds, variant) ? folds[variant] : undefined;
  if (known === undefined) return { kind: "other", update };
  return { ...known(update, fold), ...metaOf(update) };
};

/** The variants this fold maps to a kind of their own; every other one becomes `other`. */
export const FOLDED: readonly string[] = [...Object.keys(ROLES), ...Object.keys(folds)];
