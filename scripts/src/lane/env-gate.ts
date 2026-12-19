import { randomBytes } from "node:crypto";
import type { Settings } from "../core/env-secrets/env.ts";
import type { Json } from "../core/disk/files.ts";
import { callerOrigin } from "../core/thread-store/origin.ts";
import { Refusal, settle, type Failure, type Result } from "../core/primitives/result.ts";
import type { Link } from "../link/link.ts";
import { digestsOf, verdictOf } from "./env.ts";

// connect({ check_env }): every call and subscription that goes to another machine waits for the
// env check of that machine first, whatever route reached it (a client of that machine, or a
// <machine>/<thread> address from this one). The check's own two calls are not gated.
//
// A check's answer is kept in this process for KEEP_MS, keyed by the machine, the names and the
// caller's own values under a salt only this process holds: every client with the same values
// reuses it, so a passed check does not spend one of the machine's rate-limited challenges per
// client, and a client with other values is checked on its own. An unreachable machine and a
// rate_limited answer are not kept: they say nothing about the values.

export const KEEP_MS = 600_000;
/** How long a machine's state token is reused before it is asked again, per client values. */
export const STATE_REUSE_MS = 15_000;
const CHECK_OPS: ReadonlySet<string> = new Set(["env_state", "env_challenge", "env_match"]);
const SALT = randomBytes(16).toString("hex");

type Call = (op: string, params: Json) => Promise<Result<Json>>;
type Kept = {
  readonly answer: Promise<Result<object>>;
  readonly at: number;
  readonly state: string;
};

const kept = new Map<string, Kept>();
const states = new Map<string, { readonly asked: Promise<Result<object>>; readonly at: number }>();

const textsIn = (answer: object, key: string): string[] => {
  const value = Reflect.get(answer, key);
  return Array.isArray(value)
    ? value.filter((each): each is string => typeof each === "string")
    : [];
};

const answeredBy = (answer: Result<Json>): Json => {
  if (answer.kind === "error")
    throw new Refusal(answer.error.code, answer.error.message, answer.error);
  return answer;
};

/** The challenge and the match on `device` over `call`; the verdict, names only. */
export const checkEnvOn = async (
  call: Call,
  settings: Settings,
  device: string,
  names: readonly string[],
) => {
  const caller = (await callerOrigin(settings, { via: "local" })).by.id;
  const issued = answeredBy(await call("env_challenge", { names, caller }));
  const challenge = issued["challenge"];
  const salt = issued["salt"];
  if (typeof challenge !== "string" || typeof salt !== "string")
    throw new Refusal("device_unavailable", `${device} answered no challenge.`);
  const own = { ...settings.env, ...settings.given };
  const answer = answeredBy(
    await call("env_match", { challenge, digests: digestsOf(own, names, salt) }),
  );
  return verdictOf(device, {
    matched: textsIn(answer, "matched"),
    mismatched: textsIn(answer, "mismatched"),
  });
};

const keyOf = (settings: Settings, device: string, names: readonly string[]): string => {
  const sorted = [...names].sort();
  const own = { ...settings.env, ...settings.given };
  return JSON.stringify([device, sorted, digestsOf(own, sorted, SALT)]);
};

// A machine whose skill predates the env check refuses its ops by name only (link/record.ts
// unsupportedOp); say what that means for check_env, so the call is known never to have been sent.
const tooOld = (device: string, answer: Failure): Failure => {
  const op = answer.error.details?.["op"];
  if (answer.error.code !== "unsupported" || (op !== "env_state" && op !== "env_challenge"))
    return answer;
  return {
    kind: "error",
    error: {
      ...answer.error,
      message: `${device} cannot compare check_env names: ${answer.error.message}`,
      details: { ...answer.error.details, reason: "env_check_unsupported" },
    },
  };
};

/**
 * What a call on `device` must answer first, or undefined when the check passed or is off. A kept
 * answer counts only while the machine's state token is the one it was checked under (ED-24), so a
 * restart, a re-config or a changed value is checked again once the token is next asked.
 */
export const envGate =
  (
    settings: Settings,
    device: string,
    state: () => Promise<Result<object>>,
    check: () => Promise<Result<object>>,
    now: () => number = Date.now,
  ) =>
  async (): Promise<Failure | undefined> => {
    const names = settings.checkEnv;
    if (names === undefined || names.length === 0) return undefined;
    const key = keyOf(settings, device, names);
    // The token is asked at most once per STATE_REUSE_MS for these values, so a busy client spends
    // a few of the machine's state asks a minute, not one per call; a refusal is asked again.
    const seen = states.get(key);
    const reused =
      seen !== undefined && now() - seen.at < STATE_REUSE_MS ? seen : { asked: state(), at: now() };
    states.set(key, reused);
    const asked = await reused.asked;
    if (asked.kind === "error") {
      states.delete(key);
      return tooOld(device, asked);
    }
    const token = Reflect.get(asked, "state");
    if (typeof token !== "string")
      return {
        kind: "error",
        error: { code: "device_unavailable", message: `${device} answered no environment state.` },
      };
    const held = kept.get(key);
    const entry =
      held !== undefined && held.state === token && now() - held.at < KEEP_MS
        ? held
        : { answer: check(), at: now(), state: token };
    kept.set(key, entry);
    const answer = await entry.answer;
    if (answer.kind === "ok") return undefined;
    if (
      answer.error.code === "device_unavailable" ||
      answer.error.details?.["reason"] === "rate_limited"
    )
      kept.delete(key);
    return answer;
  };

/** `link` to `device` with every call but the check's own, and every subscription, gated. */
export const gatedLink = (settings: Settings, device: string, link: Link): Link => {
  if (settings.checkEnv === undefined || settings.checkEnv.length === 0) return link;
  const names = settings.checkEnv;
  const call: Call = (op, params) => link.call(op, params);
  const gate = envGate(
    settings,
    device,
    () =>
      settle(async () => {
        const caller = (await callerOrigin(settings, { via: "local" })).by.id;
        return answeredBy(await call("env_state", { names, caller }));
      }),
    () => settle(() => checkEnvOn(call, settings, device, names)),
  );
  // Whatever the gate refuses, the call it held was never written: an unreachable machine says so
  // the way the pipe route does (link/line.ts), so a keyed write is not reported as maybe run.
  const held = async (): Promise<Failure | undefined> => {
    const refused = await gate();
    if (refused === undefined || refused.error.code !== "device_unavailable") return refused;
    const details = {
      ...refused.error.details,
      link: { phase: "not_reached", route: "env_check" },
    };
    return { kind: "error", error: { ...refused.error, details } };
  };
  return {
    hello: link.hello,
    close: link.close,
    call: async (op, params, options) =>
      CHECK_OPS.has(op)
        ? link.call(op, params, options)
        : ((await held()) ?? link.call(op, params, options)),
    subscribe: (params) =>
      (async function* () {
        const refused = await held();
        if (refused !== undefined)
          throw new Refusal(refused.error.code, refused.error.message, refused.error);
        yield* link.subscribe(params);
      })(),
  };
};

/** Forget every kept answer (a test's fresh start). */
export const forgetEnvChecks = (): void => {
  kept.clear();
  states.clear();
};

/** Forget the machines' state tokens only: what STATE_REUSE_MS passing does (a test). */
export const forgetEnvStates = (): void => states.clear();
