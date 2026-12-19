import { readFile } from "node:fs/promises";
import { appendEvent } from "./event-append.ts";
import { join } from "node:path";
import type { HarnessEvent, Usage } from "../driver/contract.ts";
import { tallyFailures, type Failures } from "./failures.ts";
import { hasCode, isRecord, now, type Json } from "./files.ts";
import type { TurnId } from "./ids.ts";
import { maskJson } from "./redact.ts";
import { storedJson } from "./publication.ts";
import { assertNever } from "./result.ts";
import type { FinalStatus } from "./turns.ts";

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
  readonly append: (turn_id: TurnId, body: EventBody) => void;
  /** Appends a turn's `turn_ended` unless the log already has one; answers whether it did. */
  readonly end: (turn_id: TurnId, body: Extract<EventBody, { kind: "turn_ended" }>) => boolean;
};

// Every writer of the log appends through appendEvent (event-append.ts), which gives out `seq`.
// `hide`: values no event of this log may hold (a runner's handed values), hidden wherever they are.
export const openEventLog = (threadDir: string, hide: readonly string[] = []): EventLog => {
  const path = eventsFile(threadDir);
  const line = (turn_id: TurnId, body: EventBody) => (seq: number) =>
    storedJson(path, maskJson(hide, { seq, turn_id, at: now(), ...body }), "event");
  return {
    append: (turn_id, body) => {
      appendEvent(path, line(turn_id, body));
    },
    end: (turn_id, body) => appendEvent(path, line(turn_id, body), turn_id),
  };
};

export type Narrator = {
  readonly emit: (event: HarnessEvent) => void;
  /** Writes the text gathered so far as one `assistant` event. */
  readonly flush: () => void;
  /** The turn's failed tool calls so far, folded as their events pass. */
  readonly failures: () => Failures;
};

// A harness streams its answer in pieces. Consecutive text pieces are joined into one
// `assistant` event, written when a tool starts or the turn ends.
export const narrate = (log: EventLog, turn_id: TurnId): Narrator => {
  let text = "";
  const tools = new Map<string, string>();
  const tally = tallyFailures();
  const write = (body: EventBody): void => {
    log.append(turn_id, body);
  };
  const flush = (): void => {
    if (text === "") return;
    write({ kind: "assistant", text });
    text = "";
  };
  const emit = (event: HarnessEvent): void => {
    switch (event.type) {
      case "text":
        text += event.text;
        return;
      case "thinking":
        write({ kind: "thinking", text: event.text });
        return;
      case "tool_start":
        flush();
        tools.set(event.id, event.name);
        tally.started(event);
        write({
          kind: "tool",
          name: event.name,
          content: event.input === undefined ? "" : JSON.stringify(event.input),
        });
        return;
      case "tool_end":
        tally.ended(event);
        write({
          kind: "tool",
          name: tools.get(event.id) ?? event.id,
          content: event.output ?? "",
          ...(event.failed === undefined ? {} : { failed: event.failed }),
        });
        return;
      case "usage":
        write({
          kind: "usage",
          usage: event.usage,
          ...(event.cost_usd === undefined ? {} : { cost_usd: event.cost_usd }),
        });
        return;
      case "notice":
        write({ kind: "notice", text: event.text });
        return;
      default:
        assertNever(event);
    }
  };
  return { emit, flush, failures: tally.failures };
};
