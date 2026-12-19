import type { StoredEvent } from "./events.ts";
import { strippedText } from "./request-text.ts";
import { assertNever } from "../primitives/result.ts";
import type { StoredEntry } from "./transcript.ts";
import type { Vocabulary, VocabularyEvent } from "./vocabulary.ts";

type Shown = "turn_started" | "tool" | "assistant" | "steered" | "turn_ended";
type Lifecycle = "turn_started" | "steered" | "turn_ended";

/**
 * A thread's event as `events()` yields it: stored events whole, then `idle` once nothing runs.
 * Vocabulary 1, the default, yields today's kinds; vocabulary 2 the turn's lifecycle and the
 * entity vocabulary (core/events/vocabulary.ts). No kind is in both.
 */
export type ThreadEvent =
  | Extract<StoredEvent, { readonly kind: Shown }>
  | VocabularyEvent
  | { readonly kind: "idle" };

const LINE_LIMIT = 200;

export const clip = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit)} [cut ${text.length - limit} chars]` : text;

const lifecycle = (event: StoredEvent): Extract<StoredEvent, { kind: Lifecycle }> | undefined => {
  switch (event.kind) {
    case "turn_started":
    case "steered":
    case "turn_ended":
      return event;
    case "tool":
    case "assistant":
    case "thinking":
    case "usage":
    case "notice":
      return undefined;
    default:
      return assertNever(event);
  }
};

// Thinking, usage and notices stay in the log for thread_read and later readers; today's stream
// carries what a caller follows a turn by. The entity stream carries every entity event instead
// of today's per-turn lines, and the same turn lifecycle.
export const shown = (event: StoredEntry, vocabulary: Vocabulary = 1): ThreadEvent | undefined => {
  if ("v" in event) return vocabulary === 2 ? event : undefined;
  if (vocabulary === 2) return lifecycle(event);
  switch (event.kind) {
    case "tool":
    case "assistant":
      return event;
    case "turn_started":
    case "steered":
    case "turn_ended":
    case "thinking":
    case "usage":
    case "notice":
      return lifecycle(event);
    default:
      return assertNever(event);
  }
};

const oneLine = (text: string): string =>
  clip(strippedText(text).replace(/\s+/g, " ").trim(), LINE_LIMIT);

const textOf = (value: unknown): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const text: unknown = "text" in value ? value.text : undefined;
  return typeof text === "string" ? text : undefined;
};

const named = (value: unknown): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const kind: unknown = "kind" in value ? value.kind : undefined;
  const update: unknown = "sessionUpdate" in value ? value.sessionUpdate : undefined;
  return typeof kind === "string" ? kind : typeof update === "string" ? update : undefined;
};

// What an entity event names, after its kind and turn: its id, then what it says.
const said = (event: VocabularyEvent): readonly (string | number | undefined)[] => {
  switch (event.kind) {
    case "message":
      return [event.message_id, event.role, event.content?.map(textOf).join("")];
    case "message_chunk":
      return [event.message_id, event.role, textOf(event.content)];
    case "peer_message":
      return [event.message_id, event.content?.map(textOf).join("")];
    case "peer_message_chunk":
      return [event.message_id, textOf(event.content)];
    case "tool_call":
      return [event.tool_call_id, event.status, event.name ?? event.title];
    case "tool_call_chunk":
      return [event.tool_call_id];
    case "terminal":
      return [event.terminal_id, event.command, event.exit_status?.exit_code ?? undefined];
    case "terminal_chunk":
      return [event.terminal_id];
    case "plan":
    case "plan_removed":
      return [event.plan_id];
    case "state":
      return [event.state, event.stop_reason];
    case "usage":
      return [event.total_tokens];
    case "notice":
      return [event.severity, event.title];
    case "compaction":
      return [event.compaction_id, event.status];
    case "compaction_chunk":
      return [event.compaction_id];
    case "subagent":
      return [event.thread];
    case "request":
      return [event.request_id, event.request_kind, event.title];
    case "request_resolved":
      return [event.request_id, event.outcome];
    case "other":
      return [named(event.event) ?? named(event.update)];
    case "info":
    case "config":
    case "commands":
    case "replay_complete":
      return [];
    default:
      return assertNever(event);
  }
};

/** One line per event, starting with its kind: the form `watch` prints and a monitor filters. */
export const eventLine = (event: ThreadEvent): string => {
  if ("v" in event) {
    const parts = said(event).flatMap((part) =>
      part === undefined || part === "" ? [] : [String(part)],
    );
    return oneLine([event.kind, event.turn_id, ...parts].join(" "));
  }
  switch (event.kind) {
    case "turn_started":
      return `turn_started ${event.turn_id} ${oneLine(event.model)}`;
    case "tool":
      return `tool ${event.turn_id} ${oneLine(event.name)}`;
    case "assistant":
      return `assistant ${event.turn_id} ${oneLine(event.text)}`;
    case "steered":
      return `steered ${event.turn_id} ${oneLine(event.steer_id)}`;
    case "turn_ended":
      return `turn_ended ${event.turn_id} ${event.status} ${oneLine(event.error ?? event.response)}`;
    case "idle":
      return "idle";
    default:
      return assertNever(event);
  }
};
