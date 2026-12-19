import { asNumber, asText, isRecord, type Json } from "../disk/files.ts";
import type { ApprovalKind } from "../../driver-kit/approvals.ts";
import type { ContentBlock } from "../content/content.ts";
import { isTurnId, type TurnId } from "../primitives/ids.ts";
import type { SubagentBody } from "./subagent.ts";

// Event vocabulary 2: the entity vocabulary of the FAP event spec (an ACP v2 superset), with
// snake_case names for ACP's camelCase fields and `_meta` kept unchanged. A message, tool call,
// terminal, plan, compaction, request and child thread are entities keyed by their kind and id:
// an upsert patches the fields it carries, a chunk appends to one accumulating field. Nested
// shapes the host only passes on (content blocks, diffs, schemas) stay JSON objects here.

/** The event vocabularies a subscriber may ask for: 1 is today's stream, 2 the entity one. */
export const VOCABULARIES = [1, 2] as const;
export type Vocabulary = (typeof VOCABULARIES)[number];

/** A tool call's content: `content`, `diff`, `terminal`, `thread` or `_`-prefixed. */
export type ToolCallContent = Json & { readonly type: string };

export type Role = "user" | "assistant" | "thought" | "system";
export type ToolCallStatus =
  | "pending"
  | "in_progress"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  /** One the agent added, marked as its own. */
  | `_${string}`;

type Meta = { readonly _meta?: Json };
type Tokens = {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly thinking_tokens?: number;
  readonly cache_read_tokens?: number;
  readonly cache_write_tokens?: number;
  readonly total_tokens?: number;
};

export type MessageBody =
  | {
      readonly kind: "message";
      readonly message_id: string;
      readonly role: Role;
      readonly content?: readonly ContentBlock[];
      readonly name?: string;
    }
  | {
      readonly kind: "message_chunk";
      readonly message_id: string;
      readonly role: Role;
      readonly content: ContentBlock;
    }
  | {
      readonly kind: "peer_message";
      readonly message_id: string;
      readonly sender?: string;
      readonly recipient?: string;
      readonly sender_message_id?: string;
      readonly recipient_message_id?: string;
      readonly content?: readonly ContentBlock[];
    }
  | {
      readonly kind: "peer_message_chunk";
      readonly message_id: string;
      readonly content: ContentBlock;
    };

export type ToolCallBody =
  | {
      readonly kind: "tool_call";
      readonly tool_call_id: string;
      readonly name?: string;
      readonly title?: string;
      readonly tool_kind?: string;
      readonly status?: ToolCallStatus;
      /** The status as the agent sent it, when it is none of the known six. */
      readonly agent_status?: string;
      readonly content?: readonly ToolCallContent[];
      readonly locations?: readonly Json[];
      readonly raw_input?: unknown;
      readonly raw_output?: unknown;
      readonly parent_tool_call_id?: string;
      readonly capabilities?: Json;
    }
  | {
      readonly kind: "tool_call_chunk";
      readonly tool_call_id: string;
      readonly content: ToolCallContent;
    }
  | {
      readonly kind: "terminal";
      readonly terminal_id: string;
      readonly command?: string;
      readonly cwd?: string;
      readonly output?: string;
      readonly exit_status?: {
        readonly exit_code?: number | null;
        readonly signal?: string | null;
      };
      readonly size?: { readonly cols: number; readonly rows: number };
      readonly truncated?: boolean;
      readonly capabilities?: Json;
    }
  /** `data` is base64 bytes, appended to the terminal's output. */
  | { readonly kind: "terminal_chunk"; readonly terminal_id: string; readonly data: string };

export type SessionBody =
  | {
      readonly kind: "plan";
      readonly plan_id: string;
      readonly entries?: readonly Json[];
      readonly markdown?: string;
      readonly path?: string;
      /** The plan object's own `_meta`, where the agent's update carries one of its own as well. */
      readonly plan_meta?: Json;
    }
  | { readonly kind: "plan_removed"; readonly plan_id: string }
  | {
      readonly kind: "state";
      readonly state: string;
      readonly stop_reason?: string;
      readonly background?: readonly Json[];
      /** v2's idle state: the turn's token usage and the error that ended it, as the agent sent. */
      readonly usage?: Json;
      readonly error?: Json;
    }
  | ({ readonly kind: "info" } & Readonly<Record<string, unknown>>)
  | ({
      readonly kind: "usage";
      readonly context_used?: number;
      readonly context_size?: number;
      readonly cost?: { readonly amount: number; readonly currency: string; readonly _meta?: Json };
    } & Tokens)
  | {
      readonly kind: "notice";
      readonly severity: "info" | "warning" | "error";
      readonly title: string;
      readonly description?: string;
    }
  | { readonly kind: "config"; readonly options: readonly Json[] }
  | { readonly kind: "commands"; readonly commands: readonly Json[] }
  | {
      readonly kind: "compaction";
      readonly compaction_id: string;
      readonly status?: string;
      readonly summary?: string;
      readonly error?: string;
      readonly tokens_before?: number;
      readonly tokens_after?: number;
      readonly trigger?: string;
      readonly reason?: string;
    }
  | {
      readonly kind: "compaction_chunk";
      readonly compaction_id: string;
      readonly content: ContentBlock;
    }
  | SubagentBody;

export type RequestBody =
  | {
      readonly kind: "request";
      readonly request_id: string;
      readonly request_kind: string;
      /** The approval table's kind a permission request is decided by (driver-kit/approvals.ts). */
      readonly approval_kind?: ApprovalKind;
      readonly title: string;
      readonly description?: string;
      readonly subject?: Json;
      readonly options?: readonly Json[];
      readonly schema?: Json;
      readonly url?: string;
      readonly digest?: string;
      readonly unshowable?: { readonly path: string; readonly reason: string };
      readonly blocking: boolean;
      readonly deadline?: string;
      readonly fallback?: Json;
    }
  | {
      readonly kind: "request_resolved";
      readonly request_id: string;
      readonly outcome: "answered" | "declined" | "cancelled" | "timed_out" | "auto";
      readonly answer?: unknown;
      readonly by?: Json;
    }
  | { readonly kind: "replay_complete" }
  /** Kept whole: an ACP `session/update` variant the host does not know (`update`), or a stored kind of a newer host (`event`). */
  | { readonly kind: "other"; readonly update?: Json; readonly event?: Json };

/** One event of vocabulary 2, as a driver tells it and as its line holds it after `v: 2`. */
export type VocabularyBody = Meta & (MessageBody | ToolCallBody | SessionBody | RequestBody);
export type VocabularyKind = VocabularyBody["kind"];

const KINDS: readonly VocabularyKind[] = [
  "message",
  "message_chunk",
  "peer_message",
  "peer_message_chunk",
  "tool_call",
  "tool_call_chunk",
  "terminal",
  "terminal_chunk",
  "plan",
  "plan_removed",
  "state",
  "info",
  "usage",
  "notice",
  "config",
  "commands",
  "compaction",
  "compaction_chunk",
  "subagent",
  "request",
  "request_resolved",
  "replay_complete",
  "other",
];
export const VOCABULARY_KINDS: ReadonlySet<string> = new Set(KINDS);

/** A stored line of the new family: the envelope, `v: 2`, then the event's own fields. */
export type VocabularyEvent = {
  readonly seq: number;
  readonly turn_id: TurnId;
  readonly at: string;
  readonly v: 2;
} & VocabularyBody;

const isKnown = (json: Json & { readonly kind: string }): json is VocabularyBody =>
  VOCABULARY_KINDS.has(json.kind);

/**
 * Reads a line of the new family. The host wrote it, so its fields are taken as they are; a kind
 * this host does not know, written by a newer one, is kept whole as `other`.
 */
export const parseVocabulary = (json: Json): VocabularyEvent | undefined => {
  const seq = asNumber(json["seq"]);
  const turn_id = asText(json["turn_id"]);
  const kind = asText(json["kind"]);
  if (json["v"] !== 2 || seq === undefined || turn_id === undefined || !isTurnId(turn_id))
    return undefined;
  if (kind === undefined) return undefined;
  const { seq: _seq, turn_id: _turn, at, v: _v, ...body } = json;
  const envelope = { seq, turn_id, at: asText(at) ?? "", v: 2 as const };
  const fields = { ...body, kind };
  return isKnown(fields)
    ? { ...envelope, ...fields }
    : { ...envelope, kind: "other", event: isRecord(fields) ? fields : {} };
};
