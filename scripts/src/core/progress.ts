import type { StoredEvent } from "./events.ts";
import { assertNever } from "./result.ts";

type Shown = "turn_started" | "tool" | "assistant" | "steered" | "turn_ended";

/** A thread's event as `events()` yields it: stored events whole, then `idle` once nothing runs. */
export type ThreadEvent =
  | Extract<StoredEvent, { readonly kind: Shown }>
  | { readonly kind: "idle" };

const LINE_LIMIT = 200;

export const clip = (text: string, limit: number): string =>
  text.length > limit ? `${text.slice(0, limit)} [cut ${text.length - limit} chars]` : text;

// Thinking, usage and notices stay in the log for thread_read and later readers; the stream
// carries what a caller follows a turn by.
export const shown = (event: StoredEvent): ThreadEvent | undefined => {
  switch (event.kind) {
    case "turn_started":
    case "tool":
    case "assistant":
    case "steered":
    case "turn_ended":
      return event;
    case "thinking":
    case "usage":
    case "notice":
      return undefined;
    default:
      return assertNever(event);
  }
};

const oneLine = (text: string): string => clip(text.replace(/\s+/g, " ").trim(), LINE_LIMIT);

/** One line per event, starting with its kind: the form `watch` prints and a monitor filters. */
export const eventLine = (event: ThreadEvent): string => {
  switch (event.kind) {
    case "turn_started":
      return `turn_started ${event.turn_id} ${event.model}`;
    case "tool":
      return `tool ${event.turn_id} ${event.name}`;
    case "assistant":
      return `assistant ${event.turn_id} ${oneLine(event.text)}`;
    case "steered":
      return `steered ${event.turn_id} ${event.steer_id}`;
    case "turn_ended":
      return `turn_ended ${event.turn_id} ${event.status} ${oneLine(event.error ?? event.response)}`;
    case "idle":
      return "idle";
    default:
      return assertNever(event);
  }
};
