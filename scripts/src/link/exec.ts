import { PROTOCOL, outdatedSkill, versionedOp } from "../device/protocol.ts";
import { subscribed } from "../device/subscription.ts";
import type { Delivered, Link } from "./link.ts";
import { gateOf } from "./gate.ts";
import type { WatchPolls } from "../device/watch-polls.ts";
import { handedPlainEnv, handedSecretEnv, type Settings } from "../core/env-secrets/env.ts";
import { admitCall } from "../core/calls/handed.ts";
import { asText, isRecord, type Json } from "../core/disk/files.ts";
import { ERROR_CODES, Refusal, type Result } from "../core/primitives/result.ts";
import { checkReachName } from "../core/thread-store/target.ts";
import { LOCAL, runOn, transportOf } from "../device/reach.ts";
import { ENV_CARRIED, HANDED_OPS } from "../ops/index.ts";
import { decorate } from "./decorate.ts";
import { resumed } from "./exec-stream.ts";
import { linkFailure, reachLost, refusedStream } from "./outcome.ts";
import { systemClock, type Clock } from "./pipe.ts";
import { shellExports } from "../core/primitives/host-names.ts";

export const REMOTE_CLI = '"$HOME/.agents/skills/fap-drivers/scripts/cli.ts"';
// A remote command starts with a bare PATH that on some machines lacks the folders bun and the
// harnesses are installed in, so every line adds them before it runs the CLI.
export const TOOL_PATH = 'PATH="$PATH:$HOME/.bun/bin:$HOME/.local/bin"';
// The device answers for itself alone: asked for its threads it lists its own, never the ones it
// points to on a third machine, so two machines that hold threads on each other cannot ask in a
// circle.
// A call that carries the caller's facts (env_given) goes through its own subcommand, which a
// skill too old to read them cannot dispatch: it answers with its usage and a nonzero exit, so
// the call fails as unavailable instead of being read without them. Every other call (reads,
// lists, events) keeps the plain form any skill version answers.
const FORWARDED_CALL = "call-forwarded";
export const REMOTE_CALL = `exec bun ${REMOTE_CLI} call "$1" --device ${LOCAL}`;
const CARRYING_CALL = `exec bun ${REMOTE_CLI} ${FORWARDED_CALL} "$1"`;
export const CALL_TIMEOUT_S = 120;
const WAIT_SLICE_MS = 45_000;

export const unavailable = (device: string, output: string, reason?: string): Refusal =>
  new Refusal("device_unavailable", `${device} did not answer the call.`, {
    next_action: `Check the machine with devices(), and install the skill there: device("${device}").install().`,
    details: {
      device,
      output: output.trim().slice(-400),
      ...(reason === undefined ? {} : { reason }),
    },
  });

/** A host's printed answer as a caller on another machine reads it, whatever route carried it. */
export const decode = (settings: Settings, device: string, stdout: string): Json => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    if (error instanceof SyntaxError) throw unavailable(device, stdout);
    throw error;
  }
  if (!isRecord(parsed)) throw unavailable(device, stdout);
  if (parsed["kind"] === "ok") {
    const answer = decorate(settings, device, parsed);
    return isRecord(answer) ? { ...answer, device } : { device };
  }
  const body = parsed["error"];
  const code = isRecord(body) ? ERROR_CODES.find((known) => known === body["code"]) : undefined;
  if (!isRecord(body) || code === undefined) throw unavailable(device, stdout);
  const next_action = asText(body["next_action"]);
  const details = body["details"];
  // Marked as the device's own answer: a refusal it raised itself may come after it stored the
  // call (omo-outcome.ts), which one raised here before asking it never does.
  throw new Refusal(code, asText(body["message"]) ?? code, {
    ...(next_action === undefined ? {} : { next_action }),
    details: { ...(isRecord(details) ? details : {}), answered_by: "device" },
  });
};

// What the caller handed over in connect({ env }) travels in the call's stdin, beside the
// parameters, never on a command line; the device hands it to the runner (core/turn-runner/launch.ts).
// A call that carries env_given carries it inside the parameters.
export const secretsUnsupported = (device: string, names: readonly string[]): Refusal =>
  new Refusal(
    "unsupported",
    `The skill on ${device} predates connect({ secrets }) for its children, so they would start without ${names.join(", ")}.`,
    {
      next_action: `Update the skill there with device("${device}").install(), then call again.`,
      details: { device, reason: "env_unsupported", names },
    },
  );

const envelope = (settings: Settings, op: string, params: object) => {
  const asked = ENV_CARRIED.includes(op) ? { ...params, env_given: settings.env_given } : params;
  const { env, secrets } = HANDED_OPS.includes(op)
    ? admitCall(settings, params, () => ({
        env: handedPlainEnv(settings),
        secrets: handedSecretEnv(settings),
      }))
    : { env: {}, secrets: {} };
  const hasSecrets = Object.keys(secrets).length > 0;
  if (Object.keys(env).length === 0 && !hasSecrets)
    return { flag: "", stdin: JSON.stringify(asked), handed: {} };
  const body = {
    params: asked,
    ...(Object.keys(env).length === 0 ? {} : { env }),
    ...(hasSecrets ? { secrets } : {}),
  };
  return { flag: " --envelope", stdin: JSON.stringify(body), handed: { ...env, ...secrets } };
};

// A device whose skill predates the envelope refuses it before starting anything: by the unknown
// `env` parameter, or (the skill before this one) because the envelope hides the `env_given` it
// expects at the top. Either way the receiver needs updating, never this caller.
const predates = (error: Refusal): boolean => {
  const { details } = error.body;
  const unknown = details?.["unknown"];
  return (
    (Array.isArray(unknown) && unknown.includes("env")) || details?.["reason"] === "caller_outdated"
  );
};

const refusedEnvelope = (device: string, env: object, error: unknown): unknown => {
  if (!(error instanceof Refusal) || error.body.code !== "invalid_arguments") return error;
  if (Object.keys(env).length === 0 || !predates(error)) return error;
  const names = Object.keys(env).sort();
  return new Refusal(
    "unsupported",
    `The skill on ${device} predates connect({ env }) for its children, so they would start without ${names.join(", ")}.`,
    {
      next_action: `Update the skill there with device("${device}").install(), then call again.`,
      details: { device, reason: "env_unsupported", names },
    },
  );
};

/** How long one call may take: the device's own bound, and a local end the caller can cut. */
export type CallLimits = {
  readonly timeout_s?: number;
  readonly signal?: AbortSignal;
  readonly byId?: boolean;
};

/** Runs one SDK call on `device` and returns its answer, or throws the refusal it gave. */
export const callOn = async (
  settings: Settings,
  device: string,
  op: string,
  params: object,
  limits: CallLimits = {},
): Promise<Json> => {
  checkReachName(device);
  const via = transportOf(settings) === "hc" ? shellExports({ FAP_DRIVERS_VIA: "hc" }) : "";
  const sent = envelope(settings, op, params);
  const command = versionedOp(op)
    ? `exec bun ${REMOTE_CLI} forward "$1" --protocol ${PROTOCOL} --selector ${limits.byId ? "exact" : "bare"}`
    : ENV_CARRIED.includes(op)
      ? CARRYING_CALL
      : REMOTE_CALL;
  const output = await runOn(settings, {
    device,
    script: `${TOOL_PATH}; ${via}${command}${sent.flag}`,
    args: [op],
    stdin: sent.stdin,
    timeout_s: limits.timeout_s ?? CALL_TIMEOUT_S,
    ...(limits.signal === undefined ? {} : { signal: limits.signal }),
  });
  if (versionedOp(op) && output.exit_code === 2 && /^usage:/m.test(output.stderr))
    throw outdatedSkill(device);
  if (output.exit_code !== 0) throw reachLost(transportOf(settings), device, output);
  try {
    return decode(settings, device, output.stdout);
  } catch (error) {
    throw refusedEnvelope(device, sent.handed, error);
  }
};

/** The slice bound and clock of a long read, injected so a test can slice without waiting. */
type SliceClock = {
  readonly slice_ms?: number;
  readonly now?: () => number;
};

// One remote call may not outlive the reach's own timeout, so a long wait is several calls that
// each wait at most 45 s and stop as soon as the device reports the turns ended. The read is the
// caller's JSON as a Link call carries it, sent on as it came: only `wait_ms` is read here, and
// the device judges every other field. (Before the Link this took the parsed ReadParams, which
// would mean refusing here, in this machine's words, a read the device may take.)
export const readOn = async (
  settings: Settings,
  device: string,
  params: Json,
  clock: SliceClock = {},
  limits: CallLimits = {},
): Promise<Json> => {
  const duration = params["wait_ms"];
  if (typeof duration !== "number") return callOn(settings, device, "thread_read", params, limits);
  const slice_ms = clock.slice_ms ?? WAIT_SLICE_MS;
  const now = clock.now ?? Date.now;
  const deadline = now() + duration;
  for (;;) {
    const wait_ms = Math.max(1, Math.min(deadline - now(), slice_ms));
    const answer = await callOn(settings, device, "thread_read", { ...params, wait_ms }, limits);
    const wait = answer["wait"];
    if ((isRecord(wait) && wait["ended"] === true) || now() >= deadline) return answer;
  }
};

export type ExecOptions = { readonly clock?: Partial<Clock>; readonly watch?: WatchPolls };

export function execLink(settings: Settings, device: string, opts: ExecOptions = {}): Link {
  const stop = new AbortController();
  const clock = opts.clock?.now ?? Date.now;
  const after = opts.clock?.after ?? systemClock.after;
  const { gate, handshake, dispatched } = gateOf(settings, device, clock);
  const signalFor = (signal?: AbortSignal) =>
    signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  // Once closed, a call answers link_closed and a new subscription refuses with it: nothing more
  // starts on the reach.
  const closed = () => linkFailure(device, "not_reached", "link_closed", undefined, "exec");
  const ask = async (op: string, params: Json, limits: CallLimits): Promise<Result<Json>> => {
    try {
      const reply =
        op === "thread_read"
          ? await readOn(settings, device, params, {}, limits)
          : await callOn(settings, device, op, params, limits);
      return { ...reply, kind: "ok" };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { kind: "error", error: error.body };
    }
  };
  const call = async (op: string, params: Json, options?: CallLimits): Promise<Result<Json>> => {
    if (stop.signal.aborted) return { kind: "error", error: closed().body };
    const limits = { ...options, signal: signalFor(options?.signal) };
    if (op !== "hello") {
      const gated = await gate(op, params, limits);
      if (gated !== undefined) return gated;
    }
    return dispatched(op, await ask(op, params, limits), (next) => ask(next, {}, limits));
  };
  return {
    call,
    hello: async () => {
      if (stop.signal.aborted) throw closed();
      return handshake({ signal: signalFor() });
    },
    subscribe: ({ thread, signal, all_scope, byId, ...options }) => {
      if (stop.signal.aborted) return refusedStream(closed());
      const route = { device, thread, allScope: all_scope === true, byId: byId === true };
      // A generator's return() would wait behind a next() still waiting on the reach; this one
      // ends the subscription's own signal first, which stops its reach and ends that next().
      const own = new AbortController();
      const ending = AbortSignal.any([signalFor(signal), own.signal]);
      const values = resumed(options, {
        device,
        dial: (next) => subscribed(settings, route, next, ending, opts.watch),
        signal: ending,
        pause: (ms) => after(ms, ending),
        now: clock,
      });
      const iterator: AsyncIterableIterator<Delivered> = {
        next: () => values.next(),
        return: () => {
          own.abort();
          return values.return(undefined);
        },
        [Symbol.asyncIterator]: () => iterator,
      };
      return iterator;
    },
    close: () => {
      stop.abort();
      return Promise.resolve();
    },
  };
}
