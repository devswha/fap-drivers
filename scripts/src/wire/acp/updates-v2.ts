import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import type { Role, VocabularyBody } from "../../core/events/vocabulary.ts";
import { fapObject } from "./names.ts";
import { block, FOLDED, foldUpdate, metaOf, type Fold } from "./updates.ts";

// `session/update` on v2 to the entity vocabulary. v2 keeps most of v1's variants and folds them
// the same way (updates.ts); what it adds are upserts of whole entities (a message, a terminal),
// chunks appended to a tool call's content and a terminal's output, the session's state, whose
// `idle` ends a turn, and the end of a replay. v2 drops v1's `tool_call`, whole-plan `plan` and
// `current_mode_update`.

const V1_ONLY = ["tool_call", "plan", "current_mode_update"];

const MESSAGES: Readonly<Record<string, Role>> = {
  user_message: "user",
  agent_message: "assistant",
  agent_thought: "thought",
};

const message =
  (role: Role) =>
  (update: Json): VocabularyBody => ({
    kind: "message",
    message_id: asText(update["messageId"]) ?? "",
    role,
    ...(Array.isArray(update["content"]) ? { content: update["content"].map(block) } : {}),
  });

const folds: Readonly<Record<string, (update: Json) => VocabularyBody>> = {
  ...Object.fromEntries(
    Object.entries(MESSAGES).map(([variant, role]) => [variant, message(role)]),
  ),
  state_update: (update) => ({
    kind: "state",
    state: asText(update["state"]) ?? "unknown",
    ...(typeof update["stopReason"] === "string" ? { stop_reason: update["stopReason"] } : {}),
    ...(Array.isArray(update["background"])
      ? { background: update["background"].filter(isRecord).map(fapObject) }
      : {}),
    // An idle state's usage and error are the turn's: v2 reports a failure inside a turn there.
    ...(isRecord(update["usage"]) ? { usage: fapObject(update["usage"]) } : {}),
    ...(isRecord(update["error"]) ? { error: update["error"] } : {}),
  }),
  tool_call_content_chunk: (update) => ({
    kind: "tool_call_chunk",
    tool_call_id: asText(update["toolCallId"]) ?? "tool",
    content: {
      ...fapObject(isRecord(update["content"]) ? update["content"] : {}),
      type: contentType(update),
    },
  }),
  terminal_update: (update) => {
    const { terminal_id, ...fields } = fapObject(
      Object.fromEntries(
        Object.entries(update).filter(([name]) => name !== "sessionUpdate" && name !== "_meta"),
      ),
    );
    return { ...fields, kind: "terminal", terminal_id: asText(terminal_id) ?? "" };
  },
  terminal_output_chunk: (update) => ({
    kind: "terminal_chunk",
    terminal_id: asText(update["terminalId"]) ?? "",
    data: asText(update["data"]) ?? "",
  }),
  replay_complete: () => ({ kind: "replay_complete" }),
};

const contentType = (update: Json): string => {
  const content = update["content"];
  return (isRecord(content) ? asText(content["type"]) : undefined) ?? "_unknown";
};

/** The event one v2 `session/update` folds to: `update` is its `params.update`. */
export const foldUpdateV2 = (update: Json, fold: Fold): VocabularyBody => {
  const variant = asText(update["sessionUpdate"]) ?? "";
  const own = Object.hasOwn(folds, variant) ? folds[variant] : undefined;
  if (own === undefined) {
    return V1_ONLY.includes(variant) ? { kind: "other", update } : foldUpdate(update, fold);
  }
  // A whole entity ends the messages being written, as any update but a chunk does on v1.
  fold.messages.clear();
  return { ...own(update), ...metaOf(update) };
};

/** The v2 variants this fold maps to a kind of their own; every other one becomes `other`. */
export const FOLDED_V2: readonly string[] = [
  ...FOLDED.filter((variant) => !V1_ONLY.includes(variant)),
  ...Object.keys(folds),
];
