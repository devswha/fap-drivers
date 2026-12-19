import { handedEnv, type Settings } from "../core/env.ts";
import type { Json } from "../core/files.ts";
import { admitCall } from "../core/handed.ts";
import { Refusal, type Result } from "../core/result.ts";
import { versionedOp } from "../device/protocol.ts";
import { ENV_CARRIED, HANDED_OPS, opOf } from "../ops/index.ts";
import { decode, unavailable, type CallLimits } from "./exec.ts";
import type { CallParams, Reply } from "./frames.ts";
import { helloOf } from "./gate.ts";
import type { Hello, Link } from "./link.ts";
import { isOldSkill, linkFailure, unansweredWrite } from "./outcome.ts";
import { systemClock, type Clock, type Exit, type Pipe, type PipeProvider } from "./pipe.ts";
import { learn, unsupportedOp } from "./record.ts";
import { sessionOver, type Lost, type Session } from "./session.ts";
import { pipeSubscription } from "./subscribe.ts";

// The caller's end of the pipe route: one pipe per client and host, opened on first use with one
// hello, which every call and subscription of the client then shares by id. Answers pass through
// the same decoding as the per-call route's (exec.ts), so a caller cannot tell the routes apart
// by an answer; a call that fails says how far it got (outcome.ts).

export const VERSIONS: readonly number[] = [1];
export const HELLO_MS = 30_000;
export const CALL_MS = 120_000;
const WAIT_MARGIN_MS = 5_000;

export type Opened = { readonly session: Session; readonly hello: Hello };

const linkVersion = (device: string, link: number): Refusal =>
  new Refusal(
    "unsupported",
    `The skill on ${device} speaks link ${link}; this caller speaks link ${VERSIONS.join(", ")}.`,
    {
      next_action: `Update the skill on both machines with device(name).install(), then call again.`,
      details: { device, reason: "link_version", link, versions: [...VERSIONS] },
    },
  );

const envNotPrivate = (device: string, provider: string): Refusal =>
  new Refusal(
    "unsupported",
    `The ${provider} pipe to ${device} is not private, so what connect({ env }) handed over would cross it.`,
    {
      next_action: "Connect without env for this machine, or reach it over a private pipe.",
      details: { device, reason: "env_not_private", provider },
    },
  );

// A refusal raised before the call was sent says so, for the outcome table (omo-outcome.ts).
const unsent = ({ body }: Refusal): Refusal =>
  new Refusal(body.code, body.message, {
    ...body,
    details: { ...body.details, link: { phase: "not_reached", route: "pipe" } },
  });

// How the far end went away, given the time a process takes to report its exit after its output.
const ended = async (pipe: Pipe, clock: Clock): Promise<Exit | undefined> => {
  const wait = new AbortController();
  const late = clock.after(HELLO_MS, wait.signal).then(() => undefined);
  const exit = await Promise.race([pipe.ended, late]);
  wait.abort();
  return exit;
};

const open = async (
  settings: Settings,
  device: string,
  provider: PipeProvider,
  clock: Clock,
): Promise<Opened> => {
  let pipe: Pipe;
  try {
    pipe = await provider.open(device);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    throw linkFailure(device, "not_reached", "hello_failed", error.message);
  }
  const session = sessionOver(pipe, clock);
  const sent = await session.request({ method: "hello", params: { versions: VERSIONS } }, HELLO_MS);
  if (sent.kind === "lost") {
    // A process that ended before it answered says, by how it ended, whether it is a skill
    // without the link; a pipe that stalled past the deadline says nothing more.
    const exit = sent.overdue === true ? undefined : await ended(pipe, clock);
    await session.close();
    if (exit !== undefined && isOldSkill(exit))
      throw linkFailure(device, "not_reached", "old_skill", exit.stderr);
    throw linkFailure(device, "not_reached", "hello_failed", exit?.stderr ?? session.cause());
  }
  const failed = async (refusal: Refusal): Promise<never> => {
    await session.close();
    throw refusal;
  };
  const { reply } = sent;
  if ("error" in reply)
    return failed(linkFailure(device, "not_reached", "hello_failed", reply.error.message));
  const link = reply.result["link"];
  if (typeof link === "number" && !VERSIONS.includes(link))
    return failed(linkVersion(device, link));
  const hello = helloOf(reply.result);
  if (hello === undefined)
    return failed(linkFailure(device, "not_reached", "hello_failed", JSON.stringify(reply.result)));
  try {
    await learn(settings, device, hello, clock.now);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return failed(unsent(error));
  }
  return { session, hello };
};

// What travels with a call is what the per-call route's envelope carries (exec.ts), field for
// field: whether the caller was given env, and what it handed over, each only for the ops the
// registry marks; the selection of a thread call where the per-call route names one.
const callFrame = (settings: Settings, op: string, params: Json, byId: boolean): CallParams => {
  const env = HANDED_OPS.includes(op) ? admitCall(settings, params, () => handedEnv(settings)) : {};
  return {
    op,
    params,
    ...(ENV_CARRIED.includes(op) ? { env_given: settings.env_given } : {}),
    ...(Object.keys(env).length === 0 ? {} : { env }),
    ...(versionedOp(op) ? { selector: byId ? "exact" : "bare" } : {}),
  };
};

const deadlineOf = (params: Json): number => {
  const wait = params["wait_ms"];
  return Math.max(CALL_MS, (typeof wait === "number" ? wait : 0) + WAIT_MARGIN_MS);
};

/** The pipe route to `device` through `provider`; `connect()` does not choose it yet. */
export const stdioLink = (
  settings: Settings,
  device: string,
  provider: PipeProvider,
  clock: Clock = systemClock,
): Link => {
  let current: Promise<Opened> | undefined;
  let live: Opened | undefined;
  let closing: Promise<void> | undefined;
  const refusal = (): Refusal | undefined => {
    if (closing !== undefined) return linkFailure(device, "not_reached", "link_closed");
    // Refused before the pipe is opened, so not a byte reaches a pipe that is not private.
    if (settings.env_given && !provider.private) return envNotPrivate(device, provider.name);
    return undefined;
  };
  const session = (): Promise<Opened> => {
    const refused = refusal();
    if (refused !== undefined) return Promise.reject(refused);
    if (live !== undefined && !live.session.alive()) current = undefined;
    if (current === undefined) {
      const opening = open(settings, device, provider, clock);
      current = opening;
      live = undefined;
      const forget = (): void => {
        if (current === opening) current = undefined;
      };
      void opening.then((opened) => {
        if (current === opening) live = opened;
        return opened.session.gone.then(forget);
      }, forget);
    }
    return current;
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
    if (!opened.hello.ops.includes(op)) throw unsupportedOp(device, op, opened.hello);
    const frame = callFrame(settings, op, params, limits.byId === true);
    const sent = await opened.session.request(
      { method: "call", params: frame },
      deadlineOf(params),
      limits.signal,
    );
    return sent.kind === "lost" ? sent : answerOf(sent.reply);
  };
  const failure = (lost: Lost): Refusal =>
    linkFailure(device, lost.phase, lost.aborted === true ? "aborted" : undefined);
  const call = async (op: string, params: Json, limits: CallLimits = {}): Promise<Result<Json>> => {
    try {
      const refused = refusal();
      if (refused !== undefined) throw refused;
      const first = await attempt(op, params, limits);
      if (first.kind !== "lost") return first;
      if (first.phase === "not_reached" || first.aborted === true) throw failure(first);
      // Written and never answered: a read is asked once more on a fresh pipe, a write never.
      if (opOf(op)?.retry !== "read") throw unansweredWrite(device);
      const second = await attempt(op, params, limits);
      if (second.kind !== "lost") return second;
      throw failure(second);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return { kind: "error", error: error.body };
    }
  };
  return {
    call,
    hello: async () => (await session()).hello,
    subscribe: (params) =>
      pipeSubscription(
        { device, open: session, closed: () => closing !== undefined, deadline_ms: CALL_MS },
        params,
      ),
    close: () => {
      closing ??= (async () => {
        const opening = current;
        current = undefined;
        // An open that failed was answered to whoever started it; there is nothing to end.
        const opened = await opening?.catch(() => undefined);
        await opened?.session.farewell();
      })();
      return closing;
    },
  };
};
