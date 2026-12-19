import type { Driver } from "../driver/contract.ts";
import { hiddenValues, MCP_PREFIX } from "./mcp-servers.ts";
import {
  droppedNames,
  handedEnv,
  handedNames,
  refuseEnv,
  reservedNames,
  type Settings,
} from "./env.ts";
import { checkOf, storedCheck, unmatched } from "./env-check.ts";
import { isRecord } from "./files.ts";
import { isLive, readLock } from "./lock.ts";
import { collidesWithMarker, maskText, maskUntrusted, MIN_HANDED } from "./redact.ts";
import { checkPublication, withPublication } from "./publication.ts";
import { Refusal } from "./result.ts";
import { threadPath, type ThreadRecord } from "./store.ts";

// What the caller handed over in connect({ env }) reaches the turn's child value for value, or the
// send is refused before anything is queued: a runner already working the thread keeps the
// environment it started with, compared by its lock's hashes. A turn that races past this check
// is refused by the runner itself (core/runner.ts). Names a child of the driver would not get
// at all (a relay harness, a scrub) are refused first (checkDriver).
export const checkHanded = async (
  settings: Settings,
  record: Pick<ThreadRecord, "thread">,
  driver: Driver,
) => {
  checkDriver(settings, driver);
  const handed = handedEnv(settings);
  const names = Object.keys(handed).sort();
  if (names.length === 0) return;
  const lock = await readLock(threadPath(settings.stateDir, record.thread));
  if (lock === undefined || !(await isLive(lock))) return;
  const held = lock.env?.hashes ?? {};
  const missing = names.filter((name) => !Object.hasOwn(held, name));
  const changed = lock.env === undefined ? [] : unmatched(lock.env, handed, names);
  const next =
    "Send again once the thread is idle (its next runner is started with them), or connect without them.";
  if (missing.length > 0) {
    throw refuseEnv(
      "env_not_applied",
      missing,
      "The runner working this thread started without them",
      next,
    );
  }
  if (changed.length === 0) return;
  throw refuseEnv(
    "env_changed_while_running",
    changed,
    "The runner working this thread started with other values for them",
    next,
  );
};

// Characters as a reader counts them (an emoji is one), not UTF-16 units.
const characters = (value: string): number => [...new Intl.Segmenter().segment(value)].length;

/**
 * Refuses, before anything is posted, what no child can be handed safely: values that are not
 * strings, names of omo's own namespaces (an omo child loses them), and values too short to keep
 * out of what is stored.
 */
const refuseUnhandable = (settings: Settings): void => {
  const names = settings.not_strings;
  if (names.length > 0) {
    throw new Refusal(
      "invalid_arguments",
      `connect({ env }) set ${names.join(", ")} to a value that is not a string, which no environment can hold.`,
      {
        next_action:
          "Hand string values only (the one field of a vault entry that is the credential), or connect without them.",
        details: { reason: "env_not_string", names: [...names] },
      },
    );
  }
  const reserved = reservedNames(settings);
  if (reserved.length > 0) {
    throw refuseEnv(
      "env_reserved",
      reserved,
      "Names of omo's own namespaces (OMO_*, PI_*, SENPI_*) are not handed to a child",
      "Name them outside those namespaces, or connect without them.",
    );
  }
  // An MCP server's secret is held to the floor where its server and name are known
  // (mcp-servers.ts refuseUnmaskable), so it is refused by those, never by its minted name.
  const short = Object.entries(handedEnv(settings))
    .filter(([name]) => !name.startsWith(MCP_PREFIX))
    .filter(([, value]) => value !== "" && characters(value) < MIN_HANDED)
    .map(([name]) => name)
    .sort();
  if (short.length > 0)
    throw refuseEnv(
      "env_value_too_short",
      short,
      `A handed value shorter than ${MIN_HANDED} characters cannot be kept out of a child's output and logs without rewriting unrelated text`,
      `Hand values of at least ${MIN_HANDED} characters, or give the harness its credential another way.`,
    );
  const structural = Object.entries(handedEnv(settings))
    .filter(([, value]) => value !== "" && /^[\s,:[\]{}]+$/.test(value))
    .map(([name]) => name)
    .sort();
  if (structural.length > 0)
    throw refuseEnv(
      "env_value_structural",
      structural,
      "A handed value written only with whitespace and JSON's structural characters (, : [ ] { }) would stand between the tokens of a JSON line, where it cannot be hidden without rewriting the line",
      "Hand a value with other characters, or give the harness its credential another way.",
    );
  const collision = Object.entries(handedEnv(settings))
    .filter(([, value]) => value !== "" && collidesWithMarker(value))
    .map(([name]) => name)
    .sort();
  if (collision.length > 0)
    throw refuseEnv(
      "env_in_marker",
      collision,
      "Masked output could spell a handed value through the display marker",
      "Choose another value or connect without it.",
    );
};

/**
 * Refuses handed names a child of `driver` started here would not get: all of them for a relay
 * harness, whose session the omo CLI opens on the device (only the CLI steps here would get
 * them), and otherwise those the driver scrubs or `childEnv` drops (an unusable certificate path).
 */
export const checkDriver = (settings: Settings, driver: Driver): void => {
  const names = handedNames(settings);
  if (names.length === 0) return;
  if (driver.capabilities.placement === "relay") {
    throw refuseEnv(
      "env_relay",
      names,
      "An omo relay session is opened on the device by the omo CLI, which takes no environment from this SDK",
      "Give that omo the credential itself, or connect without those names.",
    );
  }
  if (driver.env_to_agent === false) {
    throw refuseEnv(
      "env_terminal",
      names,
      `The ${driver.label} agent runs in a terminal of its own, which a bridge only talks to: handed values would reach the bridge, never the agent`,
      "Start that terminal agent with the credential itself, or connect without those names.",
    );
  }
  const lost = droppedNames(settings, driver.scrub_env ?? []);
  if (lost.length === 0) return;
  throw refuseEnv(
    "env_scrubbed",
    lost,
    `The ${driver.label} child is started without them (its driver scrubs them, or the path is unusable)`,
    "Connect without those names, or give the harness its credential another way.",
  );
};

// What a call answers or throws comes back with every handed value hidden: a hook (fork,
// reconfigure, interrupt, close) runs with them and may quote one in its error, anywhere in it.
const detailsOf = (details: unknown) => (isRecord(details) ? { details } : {});

// What a rejection says, as text: its message, the text it is, or what JSON makes of it. Reading
// it may throw (a getter, a toJSON, a proxy): the caller turns that into a fixed error.
const textOf = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  const text = JSON.stringify(error, (_key, field: unknown) =>
    typeof field === "bigint" ? field.toString() : field,
  );
  return typeof text === "string" ? text : String(error);
};

const REJECTION = "HookRejection";

// The fixed errors this boundary made, so a caller can tell one from a hook's own Error.
const rejections = new WeakSet<Error>();

const rejection = (message: string): Error => {
  const safe = new Error(message);
  safe.name = REJECTION;
  rejections.add(safe);
  return safe;
};

/** Whether `error` is a HookRejection this boundary made in place of what a hook gave. */
export const isHookRejection = (error: unknown): boolean =>
  error instanceof Error && rejections.has(error);

// The answer for anything that could not even be read: a fixed name and message, nothing of it.
const unreadable = (): Error => rejection("A hook gave a value that could not be read.");

// The SDK's own refusal, every field read by name (a getter that is not enumerable included) and
// masked into a new one. Reading may throw: the caller turns that into the fixed error.
const refusalCopy = (values: readonly string[], refusal: Refusal): Refusal => {
  const body = refusal.body;
  const code = body.code;
  const message = body.message;
  const next_action: unknown = body.next_action;
  const details: unknown = body.details;
  return new Refusal(code, maskText(values, message), {
    ...(typeof next_action === "string" ? { next_action: maskText(values, next_action) } : {}),
    ...detailsOf(details === undefined ? undefined : maskUntrusted(values, details)),
  });
};

// Anything but the SDK's own refusal is a hook's, whatever its shape, and never passed on: a new
// error takes its place with only a name and the masked text of what it said, and none of its own
// fields, stack or prototype. Any failure while reading it gives the fixed error instead.
const replaced = (values: readonly string[], error: unknown): Error => {
  try {
    const text = maskText(values, textOf(error));
    if (!(error instanceof Error)) return rejection(text);
    const safe = new Error(text);
    safe.name = maskText(values, error.name);
    return safe;
  } catch {
    return unreadable();
  }
};

/** What a hook's call came to: its value, or what it threw, read and masked inside the boundary. */
export type HookOutcome<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly kind: "refusal"; readonly error: Refusal }
  | { readonly ok: false; readonly kind: "error" | "rejection"; readonly error: Error };

// What a hook threw, read once and inside the fixed boundary, into a copy that is safe to read
// again (by a key that keeps a refusal, a fork that wraps an error): the SDK's own refusal with
// every field masked, an Error as its masked name and message, anything else, or anything that
// throws when read, directly or nested, as a HookRejection.
const caught = (values: readonly string[], thrown: unknown): HookOutcome<never> => {
  try {
    if (thrown instanceof Refusal)
      return { ok: false, kind: "refusal", error: refusalCopy(values, thrown) };
    if (thrown instanceof Error) {
      const error = new Error(maskText(values, thrown.message));
      error.name = maskText(values, thrown.name);
      return { ok: false, kind: "error", error };
    }
    return { ok: false, kind: "rejection", error: replaced(values, thrown) };
  } catch {
    return { ok: false, kind: "rejection", error: unreadable() };
  }
};

/**
 * Runs one driver hook; every hook call site reads its failure only through this, and what it
 * returns through `read` (a copy of what the caller keeps) inside the same boundary: a value that
 * throws when read is a failure.
 */
export const hookOutcome = async <T, R = T>(
  settings: Settings,
  run: () => Promise<T>,
  read: (value: T) => R,
): Promise<HookOutcome<R>> => {
  const values = hiddenValues(handedEnv(settings));
  let value: T;
  try {
    value = await run();
  } catch (thrown) {
    return caught(values, thrown);
  }
  try {
    return { ok: true, value: read(value) };
  } catch {
    return { ok: false, kind: "rejection", error: unreadable() };
  }
};

const isRefusal = (error: unknown): error is Refusal => {
  try {
    return error instanceof Refusal;
  } catch {
    return false;
  }
};

const maskedError = (values: readonly string[], error: unknown): unknown => {
  if (values.length === 0) return error;
  // A fixed error this boundary already made is answered as it is.
  if (isHookRejection(error)) return error;
  // The SDK's own refusal keeps its shape, but what it carries may be a hook's: it is read inside
  // the same boundary, and a refusal that cannot be read gives the fixed error.
  if (isRefusal(error)) {
    try {
      return refusalCopy(values, error);
    } catch {
      return unreadable();
    }
  }
  return replaced(values, error);
};

/**
 * One pre-routing admission for a call that can publish caller data or hand an environment to a
 * child or hook. Async-local scope keeps simultaneous clients' store checks independent.
 */
export const admitCall = <T>(settings: Settings, input: unknown, run: () => T): T => {
  refuseUnhandable(settings);
  const handed = handedEnv(settings);
  const values = hiddenValues(handed);
  return withPublication(handed, () => {
    checkPublication([input, settings.stateDir, settings.workspace, settings.bins]);
    try {
      return run();
    } catch (error) {
      throw maskedError(values, error);
    }
  });
};

/** `admitCall` for a call that answers later: its rejection is masked as a throw is. */
export const admitAsync = <T>(settings: Settings, input: unknown, run: () => Promise<T>) => {
  const values = hiddenValues(handedEnv(settings));
  return admitCall(settings, input, () =>
    run().catch((error: unknown) => {
      throw maskedError(values, error);
    }),
  );
};

/** The thread tools take no environment: a send through them with names handed is refused. */
export const refuseHandedToTools = (settings: Settings): void => {
  const handed = handedNames(settings);
  if (handed.length > 0) throw relayRefusal(handed);
};

export const relayRefusal = (names: readonly string[]): Refusal =>
  refuseEnv(
    "env_relay",
    names,
    "An omo thread of your thread tools takes no environment from this SDK",
    "Give that omo the credential itself, or connect without those names.",
  );

/** The salted check of what this call hands over, kept beside the first answer of its key. */
export const handedCheck = (settings: Settings) => checkOf(handedEnv(settings));

/**
 * A keyed call answered from what its first call left on this machine is answered only for the
 * values that call handed over: other values for a name, or a name only one of them handed, are
 * refused by name, never answered with the first call's receipt.
 */
export const refuseOtherValues = (settings: Settings, stored: unknown): void => {
  const handed = handedEnv(settings);
  const check = storedCheck(stored);
  const held = Object.keys(check?.hashes ?? {});
  const names = Object.keys(handed);
  const differ = [
    ...held.filter((name) => !names.includes(name)),
    ...names.filter((name) => !held.includes(name)),
    ...(check === undefined
      ? []
      : unmatched(
          check,
          handed,
          names.filter((n) => held.includes(n)),
        )),
  ];
  if (differ.length === 0) return;
  throw refuseEnv(
    "env_changed_while_running",
    [...new Set(differ)].sort(),
    "The first call of this idempotency_key handed other values for them",
    "Call again with the values the first call handed.",
  );
};
