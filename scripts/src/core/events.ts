import { readFile } from "node:fs/promises";
import { appendEvent } from "./event-append.ts";
import { join } from "node:path";
import type { Usage } from "../driver/contract.ts";
import { hasCode, isRecord, now, type Json } from "./files.ts";
import type { TurnId } from "./ids.ts";
import { maskJson } from "./redact.ts";
import { storedJson } from "./publication.ts";
import type { FinalStatus } from "./turns.ts";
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

// A line can be half a JSON object while its writer is still writing it, so such a line is
// skipped and read again once it is complete.
export const parseLine = (line: string): Json | undefined => {
  if (line.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

const readText = async (path: string): Promise<string> => {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return "";
    throw error;
  }
};

/** The turns whose `turn_ended` event is in the log. */
export const endedTurns = async (threadDir: string): Promise<Set<string>> => {
  const ended = new Set<string>();
  for (const line of (await readText(eventsFile(threadDir))).split("\n")) {
    const event = parseLine(line);
    const turn = event?.["turn_id"];
    if (event?.["kind"] === "turn_ended" && typeof turn === "string") ended.add(turn);
  }
  return ended;
};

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
