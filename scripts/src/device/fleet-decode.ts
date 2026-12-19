import { LEVELS } from "../driver-kit/capabilities.ts";
import type { Freshness, FleetNode, FleetTurn } from "../core/fleet/fleet.ts";
import { asNumber, asText, asTexts, isRecord, type Json } from "../core/disk/files.ts";
import type { Alias } from "../core/subagents/lineage.ts";
import { parseOrigin, type Origin } from "../core/thread-store/origin.ts";
import { Refusal } from "../core/primitives/result.ts";
import { FINAL } from "../core/thread-store/turns.ts";
import type { FleetLocal } from "./fleet-read.ts";

// A device's fleet answer crosses a machine boundary, so each row is rebuilt here field by field
// from the published shape. Anything else a device sends (a response, a transcript, a field this
// SDK does not know) is dropped, and a row that is not one is left out and named.

const STATUSES = ["running", "idle", "inactive", "archived", "unknown"] as const;
const FRESHNESS: readonly Freshness[] = ["live", "cached", "unreachable"];
const TRANSPORTS = ["local", "relay", "reach", "tools"] as const;
const TURN_STATUSES = [...FINAL, "queued", "running"] as const;

const text = (json: Json, key: string): string | undefined => asText(json[key]);
const orNull = <T>(
  value: unknown,
  read: (value: unknown) => T | undefined,
): T | null | undefined => (value === null ? null : read(value));

const parseTurn = (value: unknown): FleetTurn | undefined => {
  if (!isRecord(value)) return undefined;
  const turn_id = text(value, "turn_id");
  const status = TURN_STATUSES.find((each) => each === value["status"]);
  const started_at = text(value, "started_at");
  if (turn_id === undefined || status === undefined || started_at === undefined) return undefined;
  const ended_at = text(value, "ended_at");
  const running_for_s = asNumber(value["running_for_s"]);
  const duration_s = asNumber(value["duration_s"]);
  const cost_usd = asNumber(value["cost_usd"]);
  const summary = text(value, "summary");
  return {
    turn_id,
    status,
    started_at,
    ...(ended_at === undefined ? {} : { ended_at }),
    ...(running_for_s === undefined ? {} : { running_for_s }),
    ...(duration_s === undefined ? {} : { duration_s }),
    ...(cost_usd === undefined ? {} : { cost_usd }),
    ...(summary === undefined ? {} : { summary }),
  };
};

const parseRunner = (value: unknown): FleetNode["runner"] => {
  if (!isRecord(value) || typeof value["live"] !== "boolean") return undefined;
  const pid = asNumber(value["pid"]);
  return { live: value["live"], ...(pid === undefined ? {} : { pid }) };
};

const parseNode = (value: unknown): FleetNode | undefined => {
  if (!isRecord(value) || !isRecord(value["origin"])) return undefined;
  const id = text(value, "id");
  const machine = text(value, "machine");
  const thread = text(value, "thread");
  const name = text(value, "name");
  const harness = text(value, "harness");
  const workspace = text(value, "workspace");
  const created_at = text(value, "created_at");
  const status = STATUSES.find((each) => each === value["status"]);
  const freshness = FRESHNESS.find((each) => each === value["freshness"]);
  const transport = TRANSPORTS.find((each) => each === value["transport"]);
  const age_s = asNumber(value["age_s"]);
  const model = orNull(value["model"], asText);
  const cwd = orNull(value["cwd"], asText);
  const turns = orNull(value["turns"], asNumber);
  const queued = orNull(value["queued"], asNumber);
  const cost_usd = orNull(value["cost_usd"], asNumber);
  const tokens = orNull(value["tokens"], asNumber);
  if (
    id === undefined ||
    machine === undefined ||
    thread === undefined ||
    name === undefined ||
    harness === undefined ||
    workspace === undefined ||
    created_at === undefined ||
    status === undefined ||
    freshness === undefined ||
    transport === undefined ||
    age_s === undefined ||
    model === undefined ||
    cwd === undefined ||
    turns === undefined ||
    queued === undefined ||
    cost_usd === undefined ||
    tokens === undefined
  ) {
    return undefined;
  }
  let origin: Origin;
  try {
    origin = parseOrigin(value["origin"]);
  } catch (error) {
    if (error instanceof Refusal) return undefined;
    throw error;
  }
  const ancestors = value["ancestors"];
  const current = parseTurn(value["current"]);
  const last = parseTurn(value["last"]);
  const runner = parseRunner(value["runner"]);
  const alias = text(value, "alias");
  const reasoning = LEVELS.find((each) => each === value["reasoning"]);
  const controller = text(value, "controller");
  const parent = text(value, "parent");
  const session_id = text(value, "session_id");
  const writes = asTexts(value["writes"]);
  const default_skills = asTexts(value["default_skills"]);
  const preamble = text(value, "preamble");
  // A device from before watcher counts sends none: unknown, not unwatched.
  const watched = asNumber(value["watched"]) ?? null;
  return {
    id,
    machine,
    thread,
    name,
    harness,
    workspace,
    created_at,
    model,
    cwd,
    status,
    freshness,
    age_s,
    updated_at: text(value, "updated_at") ?? created_at,
    turns,
    queued,
    cost_usd,
    tokens,
    watched,
    origin,
    ancestors:
      Array.isArray(ancestors) && ancestors.every((each) => typeof each === "string")
        ? ancestors.map(String)
        : origin.ancestors,
    truncated: typeof value["truncated"] === "boolean" ? value["truncated"] : origin.truncated,
    root: text(value, "root") ?? origin.root,
    children: [],
    transport,
    ...(alias === undefined ? {} : { alias }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(controller === undefined ? {} : { controller }),
    ...(parent === undefined ? {} : { parent }),
    ...(session_id === undefined ? {} : { session_id }),
    ...(writes.length === 0 ? {} : { writes }),
    ...(default_skills.length > 0 && { default_skills }),
    ...(preamble !== undefined && { preamble }),
    ...(current === undefined ? {} : { current }),
    ...(last === undefined ? {} : { last }),
    ...(runner === undefined ? {} : { runner }),
  };
};

// An alias the device sent that does not read as one is left out: it only helps resolve a parent.
const decodeAliases = (value: unknown): Record<string, Alias> => {
  if (!isRecord(value)) return {};
  const aliases: Record<string, Alias> = {};
  for (const [id, entry] of Object.entries(value)) {
    if (!isRecord(entry) || !isRecord(entry["origin"])) continue;
    const node = asText(entry["node"]);
    try {
      const origin = parseOrigin(entry["origin"]);
      if (node !== undefined) {
        aliases[id] = { node, origin, recorded_at: asText(entry["recorded_at"]) ?? "" };
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
    }
  }
  return aliases;
};

/** A device's `fleet_local` answer, rebuilt from the published shape only. */
export const decodeLocal = (device: string, answer: Json): FleetLocal => {
  const rows = answer["nodes"];
  if (!Array.isArray(rows)) {
    throw new Refusal("device_unavailable", `${device} answered fleet_local with no rows.`);
  }
  const nodes = rows.map(parseNode).filter((node) => node !== undefined);
  const dropped = rows.length - nodes.length;
  const reported = asText(answer["error"]);
  const errors: string[] = [
    ...(reported === undefined ? [] : [reported]),
    ...(dropped === 0 ? [] : [`${dropped} rows from ${device} were not fleet rows`]),
  ];
  const skill_head = asText(answer["skill_head"]);
  const host_id = asText(answer["host_id"]);
  return {
    machine: asText(answer["machine"]) ?? device,
    as_of: asText(answer["as_of"]) ?? "",
    nodes,
    aliases: decodeAliases(answer["aliases"]),
    ...(host_id === undefined ? {} : { host_id }),
    ...(skill_head === undefined ? {} : { skill_head }),
    ...(errors.length === 0 ? {} : { error: errors.join("; ") }),
  };
};
