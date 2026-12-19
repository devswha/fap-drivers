import { READ_WINDOW_ITEMS } from "./relay-recover.ts";
import type { ThreadContext, TurnOutcome } from "./contract.ts";
import { withInterrupt } from "./relay-interrupt.ts";
import { steerPump, type SteerPump } from "./relay-steer.ts";
import { answerOf, readOwn, rowOf, type Turn } from "./relay-steps.ts";
import { scopedForOmo } from "../device/omo-hop.ts";
import { hostSetting } from "../core/primitives/host-names.ts";

// One turn of the omo driver once its message is sent: the session is read until it is idle and
// its transcript holds this turn's answer, steers are handed to it meanwhile, and an interrupt
// stops it. Every read is the thread SDK's; nothing here starts a process.

// The thread SDK has no waiting read yet, so a turn's end is read from its listing at this
// interval; slice T1b's `threads.wait` (code-yeongyu/oh-my-openagent#14951) replaces this poll.
// The variable exists for tests, which must not wait on a real clock.
const POLL_MS = 3_000;
const POLL_ENV = "FAP_DRIVERS_RELAY_POLL_MS";

/** The interval a relay turn is polled at under `env`; the conformance bench bounds a stall by it. */
export const relayPollMs = (env: Readonly<Record<string, string | undefined>>): number => {
  const set = Number(hostSetting(env, POLL_ENV) ?? Number.NaN);
  return Number.isFinite(set) && set >= 0 ? set : POLL_MS;
};

const pollMs = (thread: ThreadContext): number => relayPollMs(thread.env);

const resolves = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });

const pause = (ms: number, signal: AbortSignal): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
    resolves(signal),
  ]).finally(() => clearTimeout(timer));
};

export const deviceOf = (thread: ThreadContext): string => {
  if (thread.device !== undefined) return thread.device;
  throw new Error("this thread names no device; create it again");
};

// Every call names the session on its device: omo looks a bare id up on every device of the
// account, which may hold it elsewhere since.
export const scoped = (thread: ThreadContext, ref: string): string => {
  const target = `${deviceOf(thread)}/${ref}`;
  scopedForOmo({ thread: target });
  return target;
};

// How many idle reads may pass before a turn whose message the session never shows is an error.
const UNSTARTED_POLLS = 20;

export const ERROR = (error: string): TurnOutcome => ({ status: "error", response: "", error });
// Re-enterable: it only reads, so a new runner can collect a turn a dead one sent.
export const collect = async (thread: ThreadContext, turn: Turn): Promise<TurnOutcome> => {
  const pump = steerPump(turn);
  try {
    return await settle(thread, turn, pump);
  } finally {
    pump.finish();
    await pump.steering();
  }
};

const settle = async (thread: ThreadContext, turn: Turn, pump: SteerPump): Promise<TurnOutcome> => {
  const { io, relay, ref } = turn;
  const device = deviceOf(thread);
  let offline = false;
  let unstarted = 0;
  for (;;) {
    const steered = pump.steered();
    const listed = await withInterrupt(turn, relay.call("thread_list", { all_scope: true }));
    if ("stopped" in listed) return listed.stopped;
    const { polled } = listed;
    if (polled.kind === "error") return ERROR(polled.error.message);
    const row = rowOf(polled.json, ref, device);
    if (row === undefined) return ERROR(`the session ${ref} is not listed on its device`);
    if (!row.online && !offline) io.emit({ type: "notice", text: "device offline" });
    offline = !row.online;
    if (row.state === "running") {
      await pause(pollMs(thread), io.interrupted);
      continue;
    }
    // A steer taken while that read ran may have started the session again.
    const handed = await withInterrupt(turn, pump.steering());
    if ("stopped" in handed) return handed.stopped;
    if (pump.steered() !== steered) continue;
    // From here a steer is refused and runs as the next turn, so no steer can be confirmed and
    // then left behind by the read below; one already on its way is waited for.
    pump.finish();
    const final = await withInterrupt(turn, pump.steering());
    if ("stopped" in final) return final.stopped;
    if (pump.steered() !== steered) continue;
    const reading = await withInterrupt(turn, readOwn(turn));
    if ("stopped" in reading) return reading.stopped;
    const read = reading.polled;
    if (read.kind === "error") return ERROR(read.error.message);
    const response = answerOf(read.json, turn.sent, turn.baseline);
    if (response !== undefined) return { status: "success", response, session_ref: { id: ref } };
    // An idle session whose transcript does not hold this turn's message has not started it yet
    // (a queued delivery, a listing that lags); the earlier turn's answer is not this one's.
    unstarted += 1;
    if (unstarted >= UNSTARTED_POLLS) {
      return ERROR(
        turn.reach === "window" && turn.baseline.after === undefined
          ? `the transcript of ${ref} never showed this turn's message within omo's read window (its newest ${READ_WINDOW_ITEMS} entries): a turn longer than that is read only from the omo release with threads.messages (MESSAGES_SINCE, oh-my-openagent#15924)`
          : `the transcript of ${ref} never showed this turn's message`,
      );
    }
    await pause(pollMs(thread), io.interrupted);
  }
};
