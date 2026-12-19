import { randomBytes } from "node:crypto";
import type { Env } from "../../driver-kit/contract.ts";
import { asText, isRecord } from "../disk/files.ts";
import { isMcpName } from "../primitives/host-names.ts";

// What a caller handed over in connect({ env }) is compared by value, never kept: a runner's lock
// and a queued turn each hold a salted hash of every handed value, so a later send (or the runner
// about to run that turn) can tell whether the child would get those values without any value
// reaching a file.

export type EnvCheck = {
  /** Random per check, so equal values under two checks hash apart. */
  readonly salt: string;
  readonly hashes: Readonly<Record<string, string>>;
};

const digest = (salt: string, name: string, value: string): string =>
  new Bun.CryptoHasher("sha256").update(`${salt}\0${name}\0${value}`).digest("hex");

export const envCheck = (values: Readonly<Record<string, string>>): EnvCheck => {
  const salt = randomBytes(16).toString("hex");
  const hashes = Object.fromEntries(
    Object.entries(values).map(([name, value]) => [name, digest(salt, name, value)]),
  );
  return { salt, hashes };
};

export const checkOf = (values: Readonly<Record<string, string>>): EnvCheck | undefined =>
  Object.keys(values).length === 0 ? undefined : envCheck(values);

/** The names of `names` whose value in `env` is not the one `check` holds (or that it lacks). */
export const unmatched = (check: EnvCheck, env: Env, names: readonly string[]): string[] =>
  names.filter((name) => {
    const value = env[name];
    return (
      !Object.hasOwn(env, name) ||
      value === undefined ||
      check.hashes[name] !== digest(check.salt, name, value)
    );
  });

export const storedCheck = (value: unknown): EnvCheck | undefined => {
  if (!isRecord(value) || !isRecord(value["hashes"])) return undefined;
  const salt = asText(value["salt"]);
  if (salt === undefined) return undefined;
  const hashes: Record<string, string> = Object.create(null);
  for (const [name, hash] of Object.entries(value["hashes"])) {
    if (typeof hash === "string") hashes[name] = hash;
  }
  return { salt, hashes };
};

/** The names `check` holds whose values `env` lacks. */
export const lacking = (check: EnvCheck | undefined, env: Env): string[] =>
  check === undefined ? [] : unmatched(check, env, Object.keys(check.hashes));

/**
 * Why a turn sent with `check` must not run: its runner was started without those values, or the
 * child it would run in gets `child` without them (its driver scrubs them, or a path is unusable).
 */
export const turnRefusal = (
  check: EnvCheck | undefined,
  runner: Env,
  child: Env,
): string | undefined => {
  if (check === undefined) return undefined;
  const names = Object.keys(check.hashes);
  const changed = lacking(check, runner);
  if (changed.length > 0) {
    return `env_changed_while_running: the runner working this thread was started without the values of ${changed.join(", ")} this turn was sent with; send it again once the thread is idle.`;
  }
  // An MCP server's secret is never in a child's env: it reaches the agent in the session open.
  const lost = unmatched(
    check,
    child,
    names.filter((name) => !isMcpName(name)),
  );
  if (lost.length === 0) return undefined;
  return `env_scrubbed: the child of this turn would start without the values of ${lost.join(", ")} it was sent with (its driver scrubs them, or the path is unusable), so it was not started.`;
};
