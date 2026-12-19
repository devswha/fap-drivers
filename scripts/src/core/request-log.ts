import { readFile } from "node:fs/promises";
import { eventsFile, parseLine, type EventLog } from "./events.ts";
import { hasCode, readJson } from "./files.ts";
import { turnFiles } from "./slots.ts";
import type { TurnId } from "./ids.ts";
import type { Turns } from "./turns.ts";
import { parseVocabulary, type VocabularyBody } from "./vocabulary.ts";

// What the event log says of a thread's requests: which are still waiting for an answer, and how
// each other one was resolved. The log is the record, so a caller on any process reads the same.

type RequestBody = Extract<VocabularyBody, { readonly kind: "request" }>;

/** A request still waiting, as thread_read lists it. */
export type PendingRequest = Omit<RequestBody, "kind"> & {
  readonly turn_id: TurnId;
  readonly at: string;
};

export type RequestLog = {
  readonly pending: readonly PendingRequest[];
  /** The outcome of each resolved request, by request_id. */
  readonly resolved: ReadonlyMap<string, string>;
};

const readText = async (path: string): Promise<string> => {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return "";
    throw error;
  }
};

export const readRequests = async (threadDir: string): Promise<RequestLog> => {
  const pending = new Map<string, PendingRequest>();
  const resolved = new Map<string, string>();
  for (const line of (await readText(eventsFile(threadDir))).split("\n")) {
    if (!line.includes('"request')) continue;
    const json = parseLine(line);
    const event = json === undefined ? undefined : parseVocabulary(json);
    if (event?.kind === "request") {
      const { kind: _kind, seq: _seq, v: _v, ...request } = event;
      pending.set(event.request_id, request);
    } else if (event?.kind === "request_resolved") {
      pending.delete(event.request_id);
      resolved.set(event.request_id, event.outcome);
    }
  }
  return { pending: [...pending.values()], resolved };
};

// A request can be answered only by the runner that raised it: the one holding the lock and also
// the claimer of its turn. A runner that took the lock but has not yet settled a dead runner's
// turn holds the lock without that claim, so the turn's requests are no longer listed.
export const heldRequests = async (
  threadDir: string,
  log: RequestLog,
  turns: Turns,
): Promise<PendingRequest[]> => {
  const holder = turns.lock?.pid;
  if (!turns.live || holder === undefined) return [];
  const held: PendingRequest[] = [];
  for (const request of log.pending) {
    const running = turns.states.some(
      (state) => state.status === "running" && state.request.turn_id === request.turn_id,
    );
    const claim = running ? await readJson(turnFiles(threadDir, request.turn_id).claim) : undefined;
    if (claim?.["pid"] === holder) held.push(request);
  }
  return held;
};

/**
 * Resolves the requests a dead runner left open in a turn it was cut off in: nothing can answer
 * them any more, whether the turn is recovered or lost, so they end `cancelled`.
 */
export const cancelCut = async (threadDir: string, log: EventLog, turn_id: TurnId) => {
  for (const request of (await readRequests(threadDir)).pending)
    if (request.turn_id === turn_id)
      log.append(turn_id, {
        v: 2,
        kind: "request_resolved",
        request_id: request.request_id,
        outcome: "cancelled",
      });
};
