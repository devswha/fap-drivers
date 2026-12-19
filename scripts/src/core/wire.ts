import { LEVELS } from "../driver/capabilities.ts";
import type { Json } from "./files.ts";
import type { FleetLocalParams, FleetParams } from "../device/fleet.ts";
import type { EventsParams } from "./follow.ts";
import type {
  ListParams,
  ModelsParams,
  RenameParams,
  SetModelParams,
  SetReasoningParams,
} from "./manage.ts";
import type { ReadParams } from "./reading.ts";
import { Refusal } from "./result.ts";
import type { SendParams } from "./send.ts";
import type { CloseParams, InterruptParams } from "./stop.ts";

// Every call's parameters are parsed here, once, whether they arrive as JSON from another
// process or from a caller in this one. A name this SDK does not know is refused, never ignored.
const STATES = ["running", "idle", "archived"] as const;
const DELIVERIES = ["auto", "steer", "follow_up"] as const;
const SCOPES = ["session", "turn"] as const;

export const bad = (key: string, expected: string): never => {
  throw new Refusal("invalid_arguments", `${key} must be ${expected}.`);
};

export const known = (json: Json, accepted: readonly string[]): void => {
  const unknown = Object.keys(json).filter((key) => !accepted.includes(key));
  if (unknown.length === 0) return;
  throw new Refusal("invalid_arguments", `Unknown parameter: ${unknown.join(", ")}.`, {
    details: { unknown, accepted },
  });
};

export const absent = (value: unknown): value is undefined | null =>
  value === undefined || value === null;

export const text = (json: Json, key: string): string | undefined => {
  const value = json[key];
  if (absent(value)) return undefined;
  return typeof value === "string" ? value : bad(key, "a string");
};

export const need = (json: Json, key: string): string => text(json, key) ?? bad(key, "a string");

const flag = (json: Json, key: string): boolean | undefined => {
  const value = json[key];
  if (absent(value)) return undefined;
  return typeof value === "boolean" ? value : bad(key, "true or false");
};

const count = (json: Json, key: string): number | undefined => {
  const value = json[key];
  if (absent(value)) return undefined;
  return typeof value === "number" ? value : bad(key, "a number");
};

export const list = (json: Json, key: string): string[] | undefined => {
  const value = json[key];
  if (absent(value)) return undefined;
  return Array.isArray(value) && value.every((item): item is string => typeof item === "string")
    ? value
    : bad(key, "a list of strings");
};

export const choice = <T extends string>(
  json: Json,
  key: string,
  allowed: readonly T[],
): T | undefined => {
  const value = text(json, key);
  if (value === undefined) return undefined;
  return allowed.find((option) => option === value) ?? bad(key, `one of ${allowed.join(", ")}`);
};

const address = (json: Json) => {
  const all_scope = flag(json, "all_scope");
  return { thread: need(json, "thread"), ...(all_scope === undefined ? {} : { all_scope }) };
};

export const listParams = (json: Json): ListParams => {
  known(json, ["all_scope", "state"]);
  const all_scope = flag(json, "all_scope");
  const state = list(json, "state")?.map(
    (name) => STATES.find((candidate) => candidate === name) ?? bad("state", STATES.join(", ")),
  );
  return {
    ...(all_scope === undefined ? {} : { all_scope }),
    ...(state === undefined ? {} : { state }),
  };
};

export const readParams = (json: Json): ReadParams => {
  known(json, ["thread", "all_scope", "cursor", "max_bytes", "wait_ms"]);
  const cursor = text(json, "cursor");
  const max_bytes = count(json, "max_bytes");
  const wait_ms = count(json, "wait_ms");
  return {
    ...address(json),
    ...(cursor === undefined ? {} : { cursor }),
    ...(max_bytes === undefined ? {} : { max_bytes }),
    ...(wait_ms === undefined ? {} : { wait_ms }),
  };
};

export const sendParams = (json: Json): SendParams => {
  const own = ["message", "delivery", "expected_turn_id", "summary", "idempotency_key"];
  known(json, ["thread", "all_scope", ...own]);
  const delivery = choice(json, "delivery", DELIVERIES);
  const expected_turn_id = text(json, "expected_turn_id");
  const summary = text(json, "summary");
  const idempotency_key = text(json, "idempotency_key");
  return {
    ...address(json),
    message: need(json, "message"),
    ...(delivery === undefined ? {} : { delivery }),
    ...(expected_turn_id === undefined ? {} : { expected_turn_id }),
    ...(summary === undefined ? {} : { summary }),
    ...(idempotency_key === undefined ? {} : { idempotency_key }),
  };
};

export const interruptParams = (json: Json): InterruptParams => {
  known(json, ["thread", "all_scope", "turn_id"]);
  const turn_id = text(json, "turn_id");
  return { ...address(json), ...(turn_id === undefined ? {} : { turn_id }) };
};

export const closeParams = (json: Json): CloseParams => {
  known(json, ["thread", "all_scope", "force", "graceful", "wait_ms"]);
  const force = flag(json, "force");
  const graceful = flag(json, "graceful");
  const wait_ms = count(json, "wait_ms");
  return {
    ...address(json),
    ...(force === undefined ? {} : { force }),
    ...(graceful === undefined ? {} : { graceful }),
    ...(wait_ms === undefined ? {} : { wait_ms }),
  };
};

const setter = (json: Json, own: readonly string[]) => {
  known(json, ["thread", "all_scope", "idempotency_key", ...own]);
  const idempotency_key = text(json, "idempotency_key");
  return { ...address(json), ...(idempotency_key === undefined ? {} : { idempotency_key }) };
};

export const renameParams = (json: Json): RenameParams => {
  const base = setter(json, ["name", "alias"]);
  const name = text(json, "name");
  const alias = text(json, "alias");
  return {
    ...base,
    ...(name === undefined ? {} : { name }),
    ...(alias === undefined ? {} : { alias }),
  };
};

export const setModelParams = (json: Json): SetModelParams => {
  const base = setter(json, ["model", "provider"]);
  const provider = text(json, "provider");
  return { ...base, model: need(json, "model"), ...(provider === undefined ? {} : { provider }) };
};

export const setReasoningParams = (json: Json): SetReasoningParams => {
  const base = setter(json, ["level", "scope"]);
  const level = choice(json, "level", LEVELS) ?? bad("level", `one of ${LEVELS.join(", ")}`);
  const scope = choice(json, "scope", SCOPES);
  return { ...base, level, ...(scope === undefined ? {} : { scope }) };
};

export const modelsParams = (json: Json): ModelsParams => {
  known(json, ["harness", "refresh"]);
  const refresh = flag(json, "refresh");
  return { harness: need(json, "harness"), ...(refresh === undefined ? {} : { refresh }) };
};

export const fleetLocalParams = (json: Json): FleetLocalParams => {
  known(json, ["include_archived"]);
  const include_archived = flag(json, "include_archived");
  return include_archived === undefined ? {} : { include_archived };
};

const machinesOf = (json: Json): FleetParams["machines"] => {
  const value = json["machines"];
  if (absent(value)) return undefined;
  if (value === "all" || value === "local") return value;
  return list(json, "machines") ?? bad("machines", '"all", "local" or a list of names');
};

export const fleetParams = (json: Json): FleetParams => {
  known(json, ["machines", "include_archived", "timeout_ms"]);
  const machines = machinesOf(json);
  const include_archived = flag(json, "include_archived");
  const timeout_ms = count(json, "timeout_ms");
  return {
    ...(machines === undefined ? {} : { machines }),
    ...(include_archived === undefined ? {} : { include_archived }),
    ...(timeout_ms === undefined ? {} : { timeout_ms }),
  };
};

export const eventsParams = (json: Json): EventsParams => {
  known(json, ["thread", "all_scope", "until_idle", "replay", "from_turn", "from_seq"]);
  const until_idle = flag(json, "until_idle");
  const replay = flag(json, "replay");
  const from_turn = text(json, "from_turn");
  const from_seq = count(json, "from_seq");
  return {
    ...address(json),
    ...(until_idle === undefined ? {} : { until_idle }),
    ...(replay === undefined ? {} : { replay }),
    ...(from_turn === undefined ? {} : { from_turn }),
    ...(from_seq === undefined ? {} : { from_seq }),
  };
};
