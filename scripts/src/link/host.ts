import type { Settings } from "../core/env.ts";
import { pollThread, startSeq, type EventsParams, type Poll } from "../core/follow.ts";
import { machineId } from "../core/origin.ts";
import { Refusal } from "../core/result.ts";
import { locate, parseAddress, requireWholeId } from "../core/target.ts";
import { skillHead } from "../device/fleet.ts";
import { resolveMachine } from "../device/machines.ts";
import { PROTOCOL, outdatedSkill } from "../device/protocol.ts";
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

/**
 * One short read for a reach that prints only when its command exits (herdr-core): the new
 * events, and the `seq` the next read starts after.
 */
export const answerPoll = async (
  settings: Settings,
  { byId, ...params }: Streamed,
  wait_ms: number,
): Promise<Poll> =>
  pollThread(
    settings,
    { ...params, thread: await streamed(settings, params.thread, byId) },
    wait_ms,
  );

/**
 * How a versioned stream names its thread (`exact`: by whole id), or the refusal of a protocol
 * this skill does not speak.
 */
export const streamSelector = (
  protocol: string | undefined,
  selector: string | undefined,
): "exact" | "bare" => {
  if (protocol !== PROTOCOL || (selector !== "exact" && selector !== "bare")) {
    throw outdatedSkill(machineId(process.env));
  }
  return selector;
};

/** This machine's id and the skill revision it runs, what a health check reports. */
export const machineIdentity = async (settings: Settings) => {
  const skill_head = await skillHead(settings);
  return { machine: machineId(settings.env), ...(skill_head === undefined ? {} : { skill_head }) };
};
