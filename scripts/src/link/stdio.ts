import { handedPlainEnv, handedSecretEnv, type Settings } from "../core/env-secrets/env.ts";
import type { Json } from "../core/disk/files.ts";
import { admitCall } from "../core/calls/handed.ts";
import { Refusal, type Result } from "../core/primitives/result.ts";
import { versionedOp } from "../device/protocol.ts";
import { ENV_CARRIED, HANDED_OPS, opOf } from "../ops/index.ts";
import { decode, secretsUnsupported, unavailable, type CallLimits } from "./exec.ts";
import type { CallParams, Reply } from "./frames.ts";
import { lineTo, type Line } from "./line.ts";
import type { Link } from "./link.ts";
import { linkFailure, refusedStream, unansweredWrite } from "./outcome.ts";
import { systemClock, type Clock, type PipeProvider } from "./pipe.ts";
import { unsupportedOp } from "./record.ts";
import { beyondCeiling } from "./ceiling.ts";
import type { Lost } from "./session.ts";
import { pipeSubscription } from "./subscribe.ts";

// The caller's end of the pipe route: the calls and subscriptions of one caller over a line
// (link/line.ts), the one pipe to the device, which they share by id. Answers pass through the
// same decoding as the per-call route's (exec.ts), so a caller cannot tell the routes apart by an
// answer; a call that fails says how far it got (outcome.ts). A call is sent at most once more:
// when it never ran (declined, link/session.ts), write or read, or when a read was written and
// never answered. It goes on whichever pipe the line holds then, a fresh one when the last ended
// or takes no new request.

const CALL_MS = 120_000;
const WAIT_MARGIN_MS = 5_000;

/** The refusal of a caller given env on a pipe that is not private, before a byte is written. */
export const envNotPrivate = (device: string, provider: string): Refusal =>
  new Refusal(
    "unsupported",
    `The ${provider} pipe to ${device} is not private, so what connect({ env }) handed over would cross it.`,
    {
      next_action: "Connect without env for this machine, or reach it over a private pipe.",
      details: { device, reason: "env_not_private", provider },
    },
  );

// What travels with a call is what the per-call route's envelope carries (exec.ts), field for
// field: whether the caller was given env, and what it handed over, each only for the ops the
// registry marks; the selection of a thread call where the per-call route names one.
const callFrame = (settings: Settings, op: string, params: Json, byId: boolean): CallParams => {
  const { env, secrets } = HANDED_OPS.includes(op)
    ? admitCall(settings, params, () => ({
        env: handedPlainEnv(settings),
        secrets: handedSecretEnv(settings),
      }))
    : { env: {}, secrets: {} };
  return {
    op,
    params,
    ...(ENV_CARRIED.includes(op) ? { env_given: settings.env_given } : {}),
    ...(Object.keys(env).length === 0 ? {} : { env }),
    ...(Object.keys(secrets).length === 0 ? {} : { secrets }),
    ...(versionedOp(op) ? { selector: byId ? "exact" : "bare" } : {}),
  };
};

// A call waits for its own wait, or for the bound the caller gave the device (an install's script
// runs for up to five minutes), and a margin for the answer to come back.
const deadlineOf = (params: Json, limits: CallLimits): number => {
  const wait = params["wait_ms"];
  const bound = Math.max(typeof wait === "number" ? wait : 0, (limits.timeout_s ?? 0) * 1000);
  return Math.max(CALL_MS, bound + WAIT_MARGIN_MS);
};

/**
 * One caller's calls over `line`. `closed` says whether the link they ride was closed: the line
 * itself, unless route selection handed the line out (selected.ts). Closing it leaves the line to
 * its other callers.
 */
export const lineLink = (settings: Settings, line: Line, closed = line.closing): Link => {
  const { device, provider } = line;
  const refusal = (): Refusal | undefined => {
    if (line.closing()) return linkFailure(device, "not_reached", "link_closed");
    // Refused before the pipe is opened, so not a byte reaches a pipe that is not private.
    if (settings.env_given && !provider.private) return envNotPrivate(device, provider.name);
    return undefined;
  };
  const session = () => {
    const refused = refusal();
    return refused === undefined ? line.session() : Promise.reject(refused);
  };
  const answerOf = (reply: Reply): Result<Json> => {
    try {
      if ("error" in reply) throw unavailable(device, reply.error.message);
      return { ...decode(settings, device, JSON.stringify(reply.result)), kind: "ok" };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { kind: "error", error: error.body };
    }
  };
  const attempt = async (
    op: string,
    params: Json,
    limits: CallLimits,
  ): Promise<Result<Json> | Lost> => {
    if (limits.signal?.aborted === true)
      return { kind: "lost", phase: "not_reached", aborted: true };
    const opened = await session();
    if (!opened.hello.ops.includes(op)) throw unsupportedOp(device, op, opened.hello.skill_head);
    const beyond = beyondCeiling(device, op, params, opened.hello);
    if (beyond !== undefined) throw beyond;
    const frame = callFrame(settings, op, params, limits.byId === true);
    if (frame.secrets !== undefined && opened.hello.secrets !== true)
      throw secretsUnsupported(device, Object.keys(frame.secrets).sort());
    const sent = await opened.session.request(
      { method: "call", params: frame },
      deadlineOf(params, limits),
      limits.signal,
    );
    return sent.kind === "lost" ? sent : answerOf(sent.reply);
  };
  const failure = (lost: Lost): Refusal =>
    linkFailure(device, lost.phase, lost.aborted === true ? "aborted" : undefined);
  const call = async (op: string, params: Json, limits: CallLimits = {}): Promise<Result<Json>> => {
    const read = opOf(op)?.retry === "read";
    try {
      for (let sent = 0; ; sent += 1) {
        const answer = await attempt(op, params, limits);
        if (answer.kind !== "lost") return answer;
        const unanswered = answer.phase === "unanswered" && answer.aborted !== true;
        // Written and never answered, a write may have run: it is never sent again.
        if (unanswered && !read) throw unansweredWrite(device);
        if (sent > 0 || !(unanswered || answer.declined === true)) throw failure(answer);
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { kind: "error", error: error.body };
    }
  };
  return {
    call,
    hello: async () => (await session()).hello,
    subscribe: (params) => {
      const refused = refusal();
      if (refused !== undefined) return refusedStream(refused);
      const dial = {
        device,
        open: session,
        closed,
        deadline_ms: CALL_MS,
        clock: line.clock,
      };
      return pipeSubscription(dial, params);
    },
    close: () => Promise.resolve(),
  };
};

/** The pipe route to `device` through `provider`, on a line of its own that `close` ends. */
export const stdioLink = (
  settings: Settings,
  device: string,
  provider: PipeProvider,
  clock: Clock = systemClock,
): Link => {
  const line = lineTo(settings, device, provider, clock);
  return { ...lineLink(settings, line), close: line.close };
};
