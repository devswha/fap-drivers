import { statSync } from "node:fs";
import { machineEnv } from "../core/env-secrets/machine-env.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import {
  openPoll,
  pollThread,
  startSeq,
  waitForPoll,
  type EventsParams,
  type Poll,
} from "../core/calls/follow.ts";
import { isRecord } from "../core/disk/files.ts";
import { machineId } from "../core/thread-store/origin.ts";
import { Refusal, settle, type ErrorBody } from "../core/primitives/result.ts";
import { ledgerPath } from "../core/process/writer-ledger.ts";
import { selectionDir } from "../core/process/writers.ts";
import { locate, parseAddress, requireWholeId } from "../core/thread-store/target.ts";
import { skillHead } from "../device/fleet-read.ts";
import { resolveMachine } from "../device/machines.ts";
import { PROTOCOL, outdatedSkill } from "../device/protocol.ts";
import { inputs } from "../ops/fields.ts";
import { parseInput } from "../ops/parse.ts";
import { followEvents } from "./follow.ts";
import type { Delivered } from "./link.ts";

// The host end of a thread's event stream: `events` and `poll` as another machine asks for them,
// and the facts this machine reports about itself.

/** A stream another machine asks for. `byId`: only a whole thread id names the thread. */
export type Streamed = EventsParams & { readonly byId: boolean };

// A machine-qualified thread, and any thread an older caller polls (`poll`) or this protocol marks
// `--selector exact`, is the thread here of that whole id; a stream a user starts by hand (`events`,
// with or without `--cursor`), or a caller of this protocol asks for by a bare name, takes a name.
const streamed = async (settings: Settings, thread: string, byId: boolean): Promise<string> => {
  const own = parseAddress(thread);
  if (own.device !== undefined) {
    const machine = await resolveMachine(settings, own.device);
    if (machine.kind !== "here") {
      throw new Refusal("not_found", `"${thread}" names a thread of another machine.`, {
        details: { thread, reason: "not_this_machine" },
      });
    }
    return `local/${own.thread}`;
  }
  return byId ? `local/${requireWholeId(thread)}` : thread;
};

/**
 * A thread's events here as another machine streams them. With `cursor` the first line is
 * `{ kind: "cursor", seq }`, the `seq` the events start after, so a subscription cut before its
 * first event resumes where it began and loses nothing.
 */
export async function* answerEvents(
  settings: Settings,
  { byId, cursor, ...params }: Streamed & { readonly cursor: boolean },
): AsyncGenerator<Delivered> {
  const thread = await streamed(settings, params.thread, byId);
  if (!cursor) {
    yield* followEvents(settings, { ...params, thread });
    return;
  }
  const { record } = await locate(settings, thread, params.all_scope);
  const pinned = { ...params, thread: `local/${record.thread}` };
  const seq = await startSeq(settings, pinned);
  yield { kind: "cursor", seq };
  yield* followEvents(settings, { ...pinned, from_seq: seq + 1 });
}

const pollParams = async (
  settings: Settings,
  { byId, ...params }: Streamed,
): Promise<EventsParams> => ({ ...params, thread: await streamed(settings, params.thread, byId) });

export const answerPoll = async (
  settings: Settings,
  spec: Streamed,
  wait_ms: number,
): Promise<Poll> => pollThread(settings, await pollParams(settings, spec), wait_ms);

export type PollRow = { readonly thread: string } & (
  | (Poll & { readonly active: boolean; readonly wake_token?: string })
  | { readonly error: ErrorBody }
);

/** Every row keeps its own reader, even two selectors of the same thread. */
export const answerPollMany = async (
  settings: Settings,
  input: unknown,
  wait_ms: number,
  wakeSince?: string,
): Promise<PollRow[]> => {
  if (!Array.isArray(input)) throw new Refusal("invalid_arguments", "poll-many needs an array.");
  if (!Number.isSafeInteger(wait_ms) || wait_ms < 0)
    throw new Refusal("invalid_arguments", "wait_ms must be a nonnegative integer.");
  if (wakeSince !== undefined && (!wakeSince || /[^a-zA-Z0-9.-]/.test(wakeSince)))
    throw new Refusal("invalid_arguments", "--wake-since needs an ASCII token.");
  const sources = await Promise.all(
    input.map(async (row: unknown) => {
      const thread = isRecord(row) && typeof row["thread"] === "string" ? row["thread"] : "";
      const source = await settle(async () => {
        if (!isRecord(row))
          throw new Refusal("invalid_arguments", "A poll spec must be an object.");
        const { byId, ...fields } = row;
        if (typeof byId !== "boolean")
          throw new Refusal("invalid_arguments", "byId must be true or false.");
        const spec = { ...parseInput(inputs.events, fields), byId };
        return openPoll(settings, await pollParams(settings, spec));
      });
      return { thread, source };
    }),
  );
  const paths = sources.flatMap(({ source }) => (source.kind === "ok" ? source.paths : []));
  const ledger = wakeSince === undefined ? undefined : ledgerPath(selectionDir(settings.stateDir));
  return waitForPoll(paths, wait_ms, async () => {
    // Never acknowledge a write newer than the snapshots: the next poll must still see that wake.
    const token =
      ledger === undefined
        ? undefined
        : (statSync(ledger, { bigint: true, throwIfNoEntry: false })?.mtimeNs.toString() ??
          "absent");
    const rows = await Promise.all(
      sources.map(async ({ thread, source }): Promise<PollRow> => {
        const row = source.kind === "error" ? source : await settle(source.read);
        if (row.kind === "error") return { thread, error: row.error };
        return {
          thread,
          events: row.events,
          seq: row.seq,
          active: row.active,
          ...(token === undefined ? {} : { wake_token: token }),
        };
      }),
    );
    const ready =
      token !== wakeSince ||
      !rows.length ||
      rows.some((r) => "error" in r || !r.active || r.events.length > 0);
    return { value: rows, ready };
  });
};

export const streamProtocol = (protocol: string | undefined): void => {
  if (protocol !== PROTOCOL) throw outdatedSkill(machineId(machineEnv()));
};

/**
 * How a versioned stream names its thread (`exact`: by whole id), or the refusal of a protocol
 * this skill does not speak.
 */
export const streamSelector = (
  protocol: string | undefined,
  selector: string | undefined,
): "exact" | "bare" => {
  streamProtocol(protocol);
  if (selector !== "exact" && selector !== "bare") {
    throw outdatedSkill(machineId(machineEnv()));
  }
  return selector;
};

/** This machine's id and the skill revision it runs, what a health check reports. */
export const machineIdentity = async (settings: Settings) => {
  const skill_head = await skillHead(settings);
  return { machine: machineId(settings.env), ...(skill_head === undefined ? {} : { skill_head }) };
};
