import { tmpdir } from "node:os";
import { LEVELS, type Capabilities } from "../driver/capabilities.ts";
import type {
  Conversation,
  Driver,
  ThreadContext,
  TurnInput,
  TurnOutcome,
} from "../driver/contract.ts";
import {
  answerOf,
  failureOf,
  isOk,
  resolveDevice,
  rowOf,
  selfDevice,
  runDirect,
  runThrough,
  SCRUB,
  wasSent,
  type Turn,
} from "../driver/relay-steps.ts";
import { asText, isRecord } from "../core/files.ts";
import { closeSession, interruptIdle, reconfigure } from "../driver/omo-control.ts";
import { Refusal } from "../core/result.ts";
import { steerPump, type SteerPump } from "../driver/relay-steer.ts";
import { withInterrupt } from "../driver/relay-interrupt.ts";

// The harness id `omo`: an omo session on a device of the account, this machine included, driven
// through the account relay with `omo remote`. Nothing is installed on the device: the runner
// stays here and every step is one short local `omo` command. `omo remote send` has no stdin form, so the message is its argument
// and is visible in the local process list while that command runs (`message_on_argv`).

const capabilities: Capabilities = {
  steer: true,
  resume: true,
  fork: false,
  structured_output: "prompted",
  usage: "none",
  presets: ["full-access", "auto", "accept-edits"],
  reasoning: LEVELS,
  handover: "native",
  models: "free",
  placement: "relay",
  message_on_argv: true,
};

// The relay CLI has no waiting read (a waiting send answers `timeout` after 120 s and misses a
// turn that already ended), so a turn's end is read from the sessions list at this interval.
// The variable exists for tests, which must not wait on a real clock.
const POLL_MS = 3_000;
const POLL_ENV = "OMO_HARNESS_RELAY_POLL_MS";

/** The interval a relay turn is polled at under `env`; the conformance bench bounds a stall by it. */
export const relayPollMs = (env: Readonly<Record<string, string | undefined>>): number => {
  const set = Number(env[POLL_ENV] ?? Number.NaN);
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

const deviceOf = (thread: ThreadContext): string => {
  if (thread.device !== undefined) return thread.device;
  throw new Error("this thread names no device; create it again");
};

// How many idle reads may pass before a turn whose message the session never shows is an error.
const UNSTARTED_POLLS = 20;

const ERROR = (error: string): TurnOutcome => ({ status: "error", response: "", error });

// Waits for one step (the send, a sessions read, the transcript read), asking for an interrupt
// the moment one comes. A confirmed stop ends the turn (the step is still awaited, so none
// outlives it); otherwise the step goes on.
const stepOrStop = async (turn: Turn, args: readonly string[]) => {
  const controller = new AbortController();
  const polling = turn.run(args, undefined, controller.signal);
  return withInterrupt(turn, polling, () => controller.abort());
};

// Re-enterable: it only reads, so a new runner can collect a turn a dead one sent.
const collect = async (thread: ThreadContext, turn: Turn): Promise<TurnOutcome> => {
  const pump = steerPump(turn);
  try {
    return await settle(thread, turn, pump);
  } finally {
    pump.finish();
    pump.cancel();
    await pump.steering();
  }
};

const settle = async (thread: ThreadContext, turn: Turn, pump: SteerPump): Promise<TurnOutcome> => {
  const { io, ref } = turn;
  const device = deviceOf(thread);
  let offline = false;
  let unstarted = 0;
  for (;;) {
    const steered = pump.steered();
    const listed = await stepOrStop(turn, ["remote", "sessions", "--device", device, "--json"]);
    if ("stopped" in listed) return listed.stopped;
    const { polled } = listed;
    const row = rowOf(polled.json, ref);
    if (row === undefined) {
      return ERROR(
        polled.code === 0
          ? `the session ${ref} is not listed on its device`
          : failureOf(polled, "omo remote sessions"),
      );
    }
    if (!row.online && !offline) io.emit({ type: "notice", text: "device offline" });
    offline = !row.online;
    if (row.state === "running") {
      await pause(pollMs(thread), io.interrupted);
      continue;
    }
    // A steer taken while that read ran may have started the session again.
    const handed = await withInterrupt(turn, pump.steering(), pump.cancel);
    if ("stopped" in handed) return handed.stopped;
    if (pump.steered() !== steered) continue;
    // From here a steer is refused and runs as the next turn, so no steer can be confirmed and
    // then left behind by the read below; one already on its way is waited for.
    pump.finish();
    const final = await withInterrupt(turn, pump.steering(), pump.cancel);
    if ("stopped" in final) return final.stopped;
    if (pump.steered() !== steered) continue;
    const reading = await stepOrStop(turn, ["thread", "read", ref, "--json"]);
    if ("stopped" in reading) return reading.stopped;
    const read = reading.polled;
    if (!isOk(read)) return ERROR(failureOf(read, "omo thread read"));
    const response = answerOf(read.json, turn.sent);
    if (response !== undefined) return { status: "success", response, session_ref: { id: ref } };
    // An idle session whose transcript does not hold this turn's message has not started it yet
    // (a queued delivery, a sessions list that lags); the earlier turn's answer is not this one's.
    unstarted += 1;
    if (unstarted >= UNSTARTED_POLLS) {
      return ERROR(`the transcript of ${ref} never showed this turn's message`);
    }
    await pause(pollMs(thread), io.interrupted);
  }
};

const openArgs = (thread: ThreadContext, turn: TurnInput): string[] => [
  "remote",
  "open",
  deviceOf(thread),
  "--project",
  thread.cwd,
  "--model",
  turn.model,
  ...(turn.reasoning === undefined ? [] : ["--thinking", turn.reasoning]),
  "--permission-preset",
  thread.preset,
  ...thread.extra_args,
  "--json",
];

// The parent pointer heads the message only while the thread has no session, since a relay
// session has no flag for it.
const headed = (thread: ThreadContext, message: string, opened: boolean): string =>
  opened || thread.context === undefined ? message : `${thread.context}\n\n${message}`;

const conversation = (thread: ThreadContext): Conversation => {
  let ref = thread.session?.id;
  // The thread's cwd is a path on the device, so the local steps run from a folder that exists.
  const place = { binary: thread.binary, cwd: tmpdir(), env: thread.env };
  return {
    run: async (turn, io) => {
      io.interruptTaken();
      const run = runThrough(io, place);
      const message = headed(thread, turn.message, ref !== undefined);
      if (ref === undefined) {
        const opened = await run(openArgs(thread, turn));
        const id =
          isOk(opened) && isRecord(opened.json) ? asText(opened.json["thread"]) : undefined;
        if (id === undefined) return ERROR(failureOf(opened, "omo remote open"));
        ref = id;
        io.session({ id });
      }
      const turnOf = { ref, sent: [message], io, run };
      const args = ["remote", "send", ref, message, "--no-wait", "--json"];
      const sending = await stepOrStop(turnOf, args);
      if ("stopped" in sending) return sending.stopped;
      if (!isOk(sending.polled)) return ERROR(failureOf(sending.polled, "omo remote send"));
      return collect(thread, turnOf);
    },
    recover: async (turn, io) => {
      io.interruptTaken();
      if (ref === undefined) return undefined;
      if (!wasSent((await io.recorded()).lines)) {
        io.emit({ type: "notice", text: "delivery uncertain: the send was never confirmed" });
        return undefined;
      }
      const sent = [turn.message, headed(thread, turn.message, false)];
      return collect(thread, { ref, sent, io, run: runThrough(io, place) });
    },
    close: () => Promise.resolve(),
  };
};

// Without a device the thread runs on this machine, which the relay lists as its own device, so
// only then is the cwd a folder here.
const prepare: Driver["prepare"] = async (params, host) => {
  const wanted = params.device;
  const binary = params.binary ?? host.which("omo");
  if (binary === undefined) {
    throw new Refusal("harness_unavailable", "The omo binary was not found on this machine.");
  }
  const observation = params.relay_device;
  if (observation) {
    if (!observation.online)
      throw new Refusal("device_unavailable", `Device ${observation.id} is offline.`, {
        details: { device: observation.id },
      });
    return { cwd_local: observation.self, device: observation.id };
  }
  const listed = await runDirect(binary, host.env)(["remote", "devices", "--json"]);
  if (listed.code !== 0) {
    throw new Refusal("device_unavailable", failureOf(listed, "omo remote devices"), {
      next_action: "Check `omo remote status`; the device service may not be connected.",
    });
  }
  return wanted === undefined
    ? { cwd_local: true, device: selfDevice(listed.json) }
    : { cwd_local: false, device: resolveDevice(listed.json, wanted) };
};

export const driver = (): Driver => ({
  id: "omo",
  contract_version: 1,
  label: "omo (through the account relay)",
  capabilities,
  default_model: "anthropic/claude-opus-5-5",
  scrub_env: SCRUB,
  locate: (host) => host.which("omo"),
  open: conversation,
  interrupt_scope: "session",
  prepare,
  interrupt_idle: interruptIdle,
  close_thread: closeSession,
  reconfigure,
});
