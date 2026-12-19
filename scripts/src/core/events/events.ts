import { appendEvent } from "./event-append.ts";
import { join } from "node:path";
import type { Usage } from "../../driver-kit/contract.ts";
import { now } from "../disk/files.ts";
import type { TurnId } from "../primitives/ids.ts";
import { maskJson } from "../redaction/redact.ts";
import { storedJson } from "../redaction/publication.ts";
import { cancelTurn, type FinalStatus } from "../thread-store/turns.ts";
import type { VocabularyBody } from "./vocabulary.ts";

export type EventBody =
  | { readonly kind: "turn_started"; readonly model: string }
  | { readonly kind: "assistant"; readonly text: string }
  | { readonly kind: "thinking"; readonly text: string }
  | {
      readonly kind: "tool";
      readonly name: string;
      readonly content: string;
      readonly failed?: boolean;
    }
  | { readonly kind: "usage"; readonly usage: Usage; readonly cost_usd?: number }
  | { readonly kind: "notice"; readonly text: string }
  | { readonly kind: "steered"; readonly steer_id: string }
  | {
      readonly kind: "turn_ended";
      readonly status: FinalStatus;
      readonly response: string;
      readonly error?: string;
    };

/** A line of the entity vocabulary as a writer hands it to the log: marked `v: 2`. */
export type VocabularyLine = { readonly v: 2 } & VocabularyBody;

export type StoredEvent = {
  readonly seq: number;
  readonly turn_id: TurnId;
  readonly at: string;
} & EventBody;

export const eventsFile = (threadDir: string): string => join(threadDir, "events.ndjson");

export type EventLog = {
  readonly append: (turn_id: TurnId, body: EventBody | VocabularyLine) => void;
  /** Appends a turn's `turn_ended` unless the log already has one; answers whether it did. */
  readonly end: (turn_id: TurnId, body: Extract<EventBody, { kind: "turn_ended" }>) => boolean;
};

// Every writer of the log appends through appendEvent (event-append.ts), which gives out `seq`.
// `hide`: values no event of this log may hold (a runner's handed values), hidden wherever they are.
export const openEventLog = (threadDir: string, hide: readonly string[] = []): EventLog => {
  const path = eventsFile(threadDir);
  const line = (turn_id: TurnId, body: EventBody | VocabularyLine) => (seq: number) =>
    storedJson(path, maskJson(hide, { seq, turn_id, at: now(), ...body }), "event");
  return {
    append: (turn_id, body) => {
      appendEvent(path, line(turn_id, body));
    },
    end: (turn_id, body) => appendEvent(path, line(turn_id, body), turn_id),
  };
};

// A closer, runner or retract caller can win the same claim. The event must
// follow the stored result, even if this is the last writer before archival.
export const cancelAndAnnounce = async (dir: string, turn: TurnId): Promise<boolean> => {
  if (!(await cancelTurn(dir, turn))) return false;
  openEventLog(dir).end(turn, { kind: "turn_ended", status: "canceled", response: "" });
  return true;
};
