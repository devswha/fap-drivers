import { hostname } from "node:os";
import type { CreateParams } from "../core/create-params.ts";
import { handedEnv, type Settings } from "../core/env.ts";
import { admitCall } from "../core/handed.ts";
import { asText, isRecord, type Json } from "../core/files.ts";
import { callerOrigin } from "../core/origin.ts";
import type { ReadParams } from "../core/reading.ts";
import { ERROR_CODES, Refusal } from "../core/result.ts";
import { checkDevice } from "../core/target.ts";
import { LOCAL, runOn, streamOn, transportOf } from "./reach.ts";

export const REMOTE_CLI = '"$HOME/.agents/skills/omo-harness/scripts/cli.ts"';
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
export const FORWARDED_CALL = "call-forwarded";
const REMOTE_CALL = `exec bun ${REMOTE_CLI} call "$1" --device ${LOCAL}`;
const CARRYING_CALL = `exec bun ${REMOTE_CLI} ${FORWARDED_CALL} "$1"`;
const CALL_TIMEOUT_S = 120;
const WAIT_SLICE_MS = 45_000;
const MOVED = ["result_path", "events_path", "receipt_path"];

export const unavailable = (device: string, output: string): Refusal =>
  new Refusal("device_unavailable", `${device} did not answer the call.`, {
    next_action: `Check the machine with devices(), and install the skill there: device("${device}").install().`,
    details: { device, output: output.trim().slice(-400) },
  });

// A path in the answer names a file on that machine, so it is handed over as `remote_*`, and a
// watch command, a shell line meant to run there, is wrapped in the reach that gets it there.
const rewire = (settings: Settings, device: string, value: unknown): unknown => {
  if (Array.isArray(value)) return value.map((item) => rewire(settings, device, item));
  if (!isRecord(value)) return value;
  const entries = Object.entries(value).map(([key, item]): [string, unknown] => [
    MOVED.includes(key) ? `remote_${key}` : key,
    rewire(settings, device, item),
  ]);
  const watch = asText(value["watch_command"]);
  if (watch === undefined) return Object.fromEntries(entries);
  return {
    ...Object.fromEntries(entries),
    device,
    watch_command: streamOn(settings, device, `${TOOL_PATH}; ${watch}`),
  };
};

const decode = (settings: Settings, device: string, stdout: string): Json => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    if (error instanceof SyntaxError) throw unavailable(device, stdout);
    throw error;
  }
  if (!isRecord(parsed)) throw unavailable(device, stdout);
  if (parsed["kind"] === "ok") {
    const answer = rewire(settings, device, parsed);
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

// The calls that can queue a turn or start a runner there carry whether this client was given an
// env, so a shared-server thread there refuses it as here. A device whose skill does not know the
// field refuses the call as an unknown parameter instead of reading it as false.
export const ENV_CARRIED: readonly string[] = [
  "thread_receipt",
  "thread_create",
  "thread_send",
  "thread_interrupt",
  "harnesses",
  "models",
];

// Every call whose work there depends on the environment a thread's child gets: the ones that may
// start a runner, the device's own judgment of which surfaces that child could use, and the
// thread hooks run outside a turn (interrupt, model, reasoning, close).
const HANDED_OPS: readonly string[] = [
  ...ENV_CARRIED,
  "thread_set_model",
  "thread_set_reasoning",
  "thread_close",
];

// What the caller handed over in connect({ env }) travels in the call's stdin, beside the
// parameters, never on a command line; the device hands it to the runner (core/launch.ts).
// A call that carries env_given carries it inside the parameters.
const envelope = (settings: Settings, op: string, params: object) => {
  const asked = ENV_CARRIED.includes(op) ? { ...params, env_given: settings.env_given } : params;
  const env = HANDED_OPS.includes(op) ? admitCall(settings, params, () => handedEnv(settings)) : {};
  if (Object.keys(env).length === 0) return { flag: "", stdin: JSON.stringify(asked), env };
  return { flag: " --envelope", stdin: JSON.stringify({ params: asked, env }), env };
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
export type CallLimits = { readonly timeout_s?: number; readonly signal?: AbortSignal };

/** Runs one SDK call on `device` and returns its answer, or throws the refusal it gave. */
export const callOn = async (
  settings: Settings,
  device: string,
  op: string,
  params: object,
  limits: CallLimits = {},
): Promise<Json> => {
  checkDevice(device);
  const via = transportOf(settings) === "hc" ? "export OMO_HARNESS_VIA=hc; " : "";
  const sent = envelope(settings, op, params);
  const output = await runOn(settings, {
    device,
    script: `${TOOL_PATH}; ${via}${ENV_CARRIED.includes(op) ? CARRYING_CALL : REMOTE_CALL}${sent.flag}`,
    args: [op],
    stdin: sent.stdin,
    timeout_s: limits.timeout_s ?? CALL_TIMEOUT_S,
    ...(limits.signal === undefined ? {} : { signal: limits.signal }),
  });
  if (output.exit_code !== 0) throw unavailable(device, `${output.stdout}${output.stderr}`);
  try {
    return decode(settings, device, output.stdout);
  } catch (error) {
    throw refusedEnvelope(device, sent.env, error);
  }
};

/** The slice bound and clock of a long read, injected so a test can slice without waiting. */
export type SliceClock = {
  readonly slice_ms?: number;
  readonly now?: () => number;
};

// One remote call may not outlive the reach's own timeout, so a long wait is several calls that
// each wait at most 45 s and stop as soon as the device reports the turns ended.
export const readOn = async (
  settings: Settings,
  device: string,
  params: ReadParams,
  clock: SliceClock = {},
): Promise<Json> => {
  if (params.wait_ms === undefined) return callOn(settings, device, "thread_read", params);
  const slice_ms = clock.slice_ms ?? WAIT_SLICE_MS;
  const now = clock.now ?? Date.now;
  const deadline = now() + params.wait_ms;
  for (;;) {
    const wait_ms = Math.max(1, Math.min(deadline - now(), slice_ms));
    const answer = await callOn(settings, device, "thread_read", { ...params, wait_ms });
    const wait = answer["wait"];
    if ((isRecord(wait) && wait["ended"] === true) || now() >= deadline) return answer;
  }
};

/**
 * The parent the child on the device can read (this session, on this machine) and who creates
 * it, worked out here: the device cannot see the caller's environment.
 */
export const withParent = async (
  settings: Settings,
  params: CreateParams,
): Promise<CreateParams> => {
  const origin = params.origin ?? (await callerOrigin(settings, { via: transportOf(settings) }));
  const thread = settings.env["PI_SESSION_ID"];
  const automatic = params.parent === undefined || params.parent === "auto";
  if (!automatic || thread === undefined) return { ...params, origin };
  return { ...params, origin, parent: { thread, origin: hostname() } };
};

/** True when the device's skill predates `origin` and refused the create for carrying one. */
export const refusedOrigin = (error: Refusal): boolean => {
  const unknown = error.body.details?.["unknown"];
  return (
    error.body.code === "invalid_arguments" && Array.isArray(unknown) && unknown.includes("origin")
  );
};
