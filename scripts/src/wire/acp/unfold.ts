import { isRecord, type Json } from "../../core/disk/files.ts";
import { assertNever } from "../../core/primitives/result.ts";
import type { ContentBlock } from "../../core/content/content.ts";
import type { Role, VocabularyBody } from "../../core/events/vocabulary.ts";
import type { AcpVersion } from "./capabilities.ts";
import { blockToAcp, toAcp } from "./names.ts";
import { unfoldSubagent } from "./subagent.ts";
import { PLAN_ID } from "./updates.ts";

// The entity vocabulary back to `session/update`, the inverse of `foldUpdate`, as the agent face
// sends a thread's events to an editor. An event folded from an agent's update goes back out as
// that update, `_meta` included. What a version has no update for goes out as nothing: v1 has no
// whole message (it is sent as one chunk per block), no state, terminal or chunked tool content;
// requests are not updates (the face asks the editor for them). Ids the host minted
// (`<turn>-<n>`, updates.ts and narrate.ts) are left out on v1, where a message id is optional,
// so an agent that sent none is given none back.

/** What one session's unfolding remembers: the tool calls the editor has been told of. */
export type Unfolding = { readonly version: AcpVersion; readonly tools: Set<string> };

export const newUnfolding = (version: AcpVersion): Unfolding => ({ version, tools: new Set() });

const CHUNKS: Readonly<Record<Role, string | undefined>> = {
  user: "user_message_chunk",
  assistant: "agent_message_chunk",
  thought: "agent_thought_chunk",
  system: undefined,
};
const MESSAGES: Readonly<Record<Role, string | undefined>> = {
  user: "user_message",
  assistant: "agent_message",
  thought: "agent_thought",
  system: undefined,
};

const acp = (value: Json): Json => {
  const converted = toAcp(value);
  return isRecord(converted) ? converted : {};
};

const block = (content: ContentBlock): Json => blockToAcp(content);

// An event as the stream yields it carries its envelope too; neither it nor the kind is a field.
const NOT_FIELDS = ["kind", "_meta", "seq", "turn_id", "at", "v"];

const fieldsOf = (event: VocabularyBody, ...names: readonly string[]): Json =>
  Object.fromEntries(
    Object.entries(event).filter(([name]) => ![...NOT_FIELDS, ...names].includes(name)),
  );

const metaOf = (event: VocabularyBody): Json =>
  event["_meta"] === undefined ? {} : { _meta: event["_meta"] };

const update = (sessionUpdate: string, event: VocabularyBody, fields: Json): Json[] => [
  { sessionUpdate, ...fields, ...metaOf(event) },
];

const isModeOnly = (options: readonly Json[]): Json | undefined => {
  const [only] = options;
  return options.length === 1 && only?.["id"] === "mode" && only["category"] === "mode"
    ? only
    : undefined;
};

/** The `session/update` objects one event of `turn` goes out as on the session's version. */
export const unfoldEvent = (event: VocabularyBody, turn: string, state: Unfolding): Json[] => {
  const v1 = state.version === "v1";
  const idOf = (message_id: string): Json =>
    v1 && message_id.startsWith(`${turn}-`) ? {} : { messageId: message_id };
  switch (event.kind) {
    case "message_chunk": {
      const variant = CHUNKS[event.role];
      if (variant === undefined) return [];
      return update(variant, event, { ...idOf(event.message_id), content: block(event.content) });
    }
    case "message": {
      const content = event.content ?? [];
      if (!v1) {
        const variant = MESSAGES[event.role];
        if (variant === undefined) return [];
        return update(variant, event, { messageId: event.message_id, content: content.map(block) });
      }
      const variant = CHUNKS[event.role];
      if (variant === undefined) return [];
      return content.flatMap((each) =>
        update(variant, event, { ...idOf(event.message_id), content: block(each) }),
      );
    }
    case "peer_message": {
      const { sender, recipient, message_id, ...rest } = fieldsOf(event);
      return update("session_message", event, {
        messageId: message_id,
        ...(sender === undefined ? {} : { senderSessionId: sender }),
        ...(recipient === undefined ? {} : { recipientSessionId: recipient }),
        ...acp(rest),
      });
    }
    case "peer_message_chunk":
      return update("session_message_chunk", event, {
        messageId: event.message_id,
        content: block(event.content),
      });
    case "tool_call": {
      const seen = state.tools.has(event.tool_call_id);
      state.tools.add(event.tool_call_id);
      // `agent_status` is the status as the agent sent it, where the fold kept its own spelling in
      // `status` (updates.ts): the agent's goes back out.
      const { tool_kind, agent_status, ...rest } = fieldsOf(event);
      const variant = v1 && !seen ? "tool_call" : "tool_call_update";
      return update(variant, event, {
        ...acp(rest),
        ...(tool_kind === undefined ? {} : { kind: tool_kind }),
        ...(typeof agent_status === "string" ? { status: agent_status } : {}),
      });
    }
    case "tool_call_chunk":
      return v1 ? [] : update("tool_call_content_chunk", event, acp(fieldsOf(event)));
    case "terminal":
      return v1 ? [] : update("terminal_update", event, acp(fieldsOf(event)));
    case "terminal_chunk":
      return v1 ? [] : update("terminal_output_chunk", event, acp(fieldsOf(event)));
    case "plan": {
      const { plan_meta, ...fields } = fieldsOf(event, "plan_id");
      const rest = acp(fields);
      if (v1 && event.plan_id === PLAN_ID) return update("plan", event, rest);
      const own = plan_meta === undefined ? {} : { _meta: plan_meta };
      return update("plan_update", event, { plan: { planId: event.plan_id, ...rest, ...own } });
    }
    case "plan_removed":
      return update("plan_removed", event, { planId: event.plan_id });
    case "state":
      return v1 ? [] : update("state_update", event, acp(fieldsOf(event)));
    case "info":
      return update("session_info_update", event, acp(fieldsOf(event)));
    case "usage": {
      const { context_used, context_size, cost } = event;
      if (context_used === undefined || context_size === undefined) return [];
      return update("usage_update", event, {
        used: context_used,
        size: context_size,
        ...(cost === undefined ? {} : { cost }),
      });
    }
    case "notice":
      return update("notice", event, acp(fieldsOf(event)));
    case "config": {
      const mode = v1 ? isModeOnly(event.options) : undefined;
      if (mode !== undefined)
        return update("current_mode_update", event, { currentModeId: mode["current_value"] });
      return update("config_option_update", event, { configOptions: event.options.map(acp) });
    }
    case "commands":
      return update("available_commands_update", event, {
        availableCommands: event.commands.map(acp),
      });
    case "compaction":
      return update("compaction_update", event, acp(fieldsOf(event)));
    case "compaction_chunk":
      return update("compaction_summary_chunk", event, acp(fieldsOf(event)));
    case "subagent":
      return update("subagent_update", event, unfoldSubagent(event));
    case "replay_complete":
      return v1 ? [] : update("replay_complete", event, {});
    case "other":
      return event.update === undefined ? [] : [event.update];
    case "request":
    case "request_resolved":
      return [];
    default:
      return assertNever(event);
  }
};
