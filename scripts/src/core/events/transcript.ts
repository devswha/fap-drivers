import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { eventsFile, type EventBody, type StoredEvent } from "./events.ts";
import { hasCode, parseJsonLine } from "../disk/files.ts";
import { sanitizeRequest } from "./shown.ts";
import { asNumber, asText, isRecord, type Json } from "../disk/files.ts";
import { isTurnId, type TurnId } from "../primitives/ids.ts";
import { clip } from "./progress.ts";
import { assertNever, Refusal } from "../primitives/result.ts";
import { lineReader } from "../disk/tail.ts";
import { FINAL, parseUsage, type TurnState } from "../thread-store/turns.ts";
import { parseVocabulary, type VocabularyEvent } from "./vocabulary.ts";

export type Item = {
  readonly seq: number;
  readonly turn_id: TurnId;
  readonly role: "user" | "assistant" | "tool";
  readonly content: string;
  readonly name?: string;
};

export type Page = {
  readonly items: readonly Item[];
  readonly truncated: boolean;
  readonly next_cursor?: string;
};

export const DEFAULT_BYTES = 131_072;
export const MAX_BYTES = 1_048_576;

const bodyOf = (json: Json): EventBody | undefined => {
  const text = asText(json["text"]);
  switch (json["kind"]) {
    case "turn_started": {
      const model = asText(json["model"]);
      return model === undefined ? undefined : { kind: "turn_started", model };
    }
    case "assistant":
    case "thinking":
    case "notice":
      return text === undefined ? undefined : { kind: json["kind"], text };
    case "tool": {
      const name = asText(json["name"]);
      const failed = json["failed"];
      if (name === undefined) return undefined;
      const content = asText(json["content"]) ?? "";
      return { kind: "tool", name, content, ...(failed === true ? { failed } : {}) };
    }
    case "usage": {
      const usage = parseUsage(json["usage"]);
      const cost_usd = asNumber(json["cost_usd"]);
      if (usage === undefined) return undefined;
      return { kind: "usage", usage, ...(cost_usd === undefined ? {} : { cost_usd }) };
    }
    case "steered": {
      const steer_id = asText(json["steer_id"]);
      return steer_id === undefined ? undefined : { kind: "steered", steer_id };
    }
    case "turn_ended": {
      const status = FINAL.find((candidate) => candidate === json["status"]);
      const error = asText(json["error"]);
      if (status === undefined) return undefined;
      const response = asText(json["response"]) ?? "";
      return { kind: "turn_ended", status, response, ...(error === undefined ? {} : { error }) };
    }
    default:
      return undefined;
  }
};

const eventOf = (json: Json | undefined): StoredEvent | undefined => {
  if (!isRecord(json) || json["v"] !== undefined) return undefined;
  const seq = asNumber(json["seq"]);
  const turn_id = asText(json["turn_id"]);
  const body = bodyOf(json);
  if (seq === undefined || turn_id === undefined || !isTurnId(turn_id) || body === undefined) {
    return undefined;
  }
  return { seq, turn_id, at: asText(json["at"]) ?? "", ...body };
};

export const parseEvent = (line: string): StoredEvent | undefined => eventOf(parseJsonLine(line));

/** A line of either vocabulary: today's events, and the entity vocabulary's, marked `v: 2`. */
export type StoredEntry = StoredEvent | VocabularyEvent;

export const parseEntry = (line: string): StoredEntry | undefined => {
  const json = parseJsonLine(line);
  if (json?.["v"] === undefined) return eventOf(json);
  const event = parseVocabulary(json);
  if (event?.kind !== "request") return event;
  const clean = sanitizeRequest(event);
  return (
    parseVocabulary({
      ...clean,
      seq: event.seq,
      turn_id: event.turn_id,
      at: event.at,
      v: event.v,
      kind: "request",
    }) ?? event
  );
};

export const readEntries = async (threadDir: string): Promise<StoredEntry[]> => {
  let raw: string;
  try {
    raw = await readFile(eventsFile(threadDir), "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
  const entries: StoredEntry[] = [];
  for (const line of raw.split("\n")) {
    const entry = parseEntry(line);
    if (entry !== undefined) entries.push(entry);
  }
  return entries;
};

export const readEntriesSync = (threadDir: string): StoredEntry[] => {
  const path = eventsFile(threadDir);
  if (!existsSync(path)) return [];
  const entries: StoredEntry[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const entry = parseEntry(line);
    if (entry !== undefined) entries.push(entry);
  }
  return entries;
};

/** Every non-empty line of the thread's events.ndjson, keeping undefined for unparsed lines. */
export const readLogRecordsSync = (threadDir: string): readonly (StoredEntry | undefined)[] => {
  const path = eventsFile(threadDir);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map(parseEntry);
};

/** The turns whose `turn_ended` event is in the log. */
export const endedTurns = async (threadDir: string): Promise<Set<string>> => {
  const ended = new Set<string>();
  for (const entry of await readEntries(threadDir)) {
    if (!("v" in entry) && entry.kind === "turn_ended") ended.add(entry.turn_id);
  }
  return ended;
};

const readerOf =
  <T>(parse: (line: string) => T | undefined) =>
  (threadDir: string): (() => Promise<T[]>) => {
    const read = lineReader(eventsFile(threadDir));
    return async () => (await read()).flatMap((line) => parse(line) ?? []);
  };

/** The one reader of a thread's events.ndjson: each call returns today's events written since. */
export const eventReader = readerOf(parseEvent);
/** The same reader for both vocabularies, for a stream that asks for the entity one. */
export const entryReader = readerOf(parseEntry);

type Draft = Omit<Item, "seq">;

const draftOf = (event: StoredEvent): Draft[] => {
  switch (event.kind) {
    case "assistant":
      return [{ turn_id: event.turn_id, role: "assistant", content: event.text }];
    case "tool":
      return [{ turn_id: event.turn_id, role: "tool", name: event.name, content: event.content }];
    case "turn_started":
    case "thinking":
    case "usage":
    case "notice":
    case "steered":
    case "turn_ended":
      return [];
    default:
      return assertNever(event);
  }
};

export const readItems = async (
  threadDir: string,
  states: readonly TurnState[],
): Promise<Item[]> => {
  const events = await eventReader(threadDir)();
  const drafts = states.flatMap(({ request }): Draft[] => [
    { turn_id: request.turn_id, role: "user", content: request.message },
    ...events.filter((event) => event.turn_id === request.turn_id).flatMap(draftOf),
  ]);
  return drafts.map((draft, index) => ({ seq: index + 1, ...draft }));
};

export const encodeCursor = (before: number): string =>
  Buffer.from(String(before)).toString("base64url");

const decodeCursor = (cursor: string, total: number): number => {
  const before = Number.parseInt(Buffer.from(cursor, "base64url").toString(), 10);
  if (Number.isInteger(before) && before >= 1 && before <= total + 1) return before;
  throw new Refusal("cursor_stale", "The cursor does not point into this transcript.", {
    next_action: "Read again without a cursor.",
  });
};

export const pageItems = (
  items: readonly Item[],
  window: { readonly cursor?: string; readonly max_bytes: number },
): Page => {
  const before =
    window.cursor === undefined ? items.length + 1 : decodeCursor(window.cursor, items.length);
  const kept: Item[] = [];
  let bytes = 0;
  for (const item of items.slice(0, before - 1).toReversed()) {
    const size = Buffer.byteLength(item.content);
    if (kept.length > 0 && bytes + size > window.max_bytes) break;
    const fits = size <= window.max_bytes;
    kept.unshift(fits ? item : { ...item, content: clip(item.content, window.max_bytes) });
    bytes += size;
  }
  const first = kept[0];
  const truncated = first !== undefined && first.seq > 1;
  return { items: kept, truncated, ...(truncated ? { next_cursor: encodeCursor(first.seq) } : {}) };
};
