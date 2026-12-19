import { hostname } from "node:os";
import { basename } from "node:path";
import type { Env } from "../../driver-kit/contract.ts";
import type { Settings } from "../env-secrets/env.ts";
import { asNumber, asText, CorruptStateError, isRecord, now, type Json } from "../disk/files.ts";
import { hostSetting } from "../primitives/host-names.ts";
import { isThreadId } from "../primitives/ids.ts";
import { Refusal } from "../primitives/result.ts";
import { readRecord, threadPath, type ThreadRecord } from "./store.ts";

// Who created a thread is written once, when it is created, and never guessed afterwards. A
// thread that creates threads of its own tells its children who it is through the environment
// (FAP_DRIVERS_THREAD and FAP_DRIVERS_MACHINE), so the tree holds across harnesses and machines.

export const CREATOR_KINDS = [
  "harness_thread",
  "omo_session",
  "terminal",
  "process",
  "legacy",
] as const;
export type CreatorKind = (typeof CREATOR_KINDS)[number];

export const VIAS = ["local", "hc", "ssh", "relay", "tools"] as const;

export type Creator = {
  readonly kind: CreatorKind;
  readonly id: string;
  readonly machine: string;
  readonly harness?: string;
  readonly session_file?: string;
  readonly pid?: number;
  readonly ppid?: number;
  readonly command?: string;
};

export type Origin = {
  readonly by: Creator;
  /** The creator's id; left out when the creator is a plain process and the thread is a root. */
  readonly parent?: string;
  readonly root: string;
  /** Oldest first, the parent last; at most ANCESTORS_CAP, the newest kept. */
  readonly ancestors: readonly string[];
  readonly truncated: boolean;
  readonly via: (typeof VIAS)[number];
  readonly recorded_at: string;
};

export const ANCESTORS_CAP = 32;

const set = (value: string | undefined): string | undefined => (value === "" ? undefined : value);

// A relay label such as `omo CLI on <host>.local` names the host it runs on.
export const LABEL_HOST = / on (\S+)$/;

// The longest name a device address carries (core/thread-store/target.ts), how much of a hash ends a key cut
// to it, and how much of the key it keeps before that hash.
const KEY_MAX = 63;
const KEY_HASH = 8;
const KEY_KEPT = KEY_MAX - KEY_HASH - 1;

const keyOf = (name: string): string =>
  (LABEL_HOST.exec(name)?.[1] ?? name)
    .toLowerCase()
    .replace(/\.local$/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "");

/**
 * The machine id a device name stands for: the host a relay label names, else the name itself,
 * whole, lowercased and without a `.local` suffix, with every run of characters a device address
 * cannot carry (a space in a relay label) made one '-'. It is always a valid `<device>/<thread>`
 * prefix. A name is never cut at a dot: `build-box` and `build-box.staging` are two machines. A
 * key longer than an address carries keeps its start and ends in a hash of the whole key, so two
 * long names that share their first characters stay two machines.
 */
export const deviceKey = (name: string): string => {
  const key = keyOf(name);
  if (key === "") return "device";
  if (key.length <= KEY_MAX) return key;
  const hash = new Bun.CryptoHasher("sha256").update(key).digest("hex").slice(0, KEY_HASH);
  return `${key.slice(0, KEY_KEPT)}-${hash}`;
};

/**
 * The machine id a skill from before sisyphuslabs/omo-harness-skill#87 gave a name: its key cut to the first 63 characters,
 * with no hash. It differs from deviceKey's only for a key longer than an address carries, and the
 * addresses, node ids and lineage such a machine wrote then carry it, so it still names that
 * machine wherever one is matched (device/machines.ts, core/fleet/fleet-tree.ts, `sameNode`).
 */
export const cutKey = (name: string): string => {
  const key = keyOf(name);
  return key === "" ? "device" : key.slice(0, KEY_MAX);
};

// Whether `cut` can be the id a skill from before sisyphuslabs/omo-harness-skill#87 gave the machine deviceKey now calls `id`:
// both are as long as an address carries, `id` ends in a hash, and they agree on what it keeps.
const cutOf = (cut: string, id: string): boolean =>
  cut !== id &&
  cut.length === KEY_MAX &&
  /^-[0-9a-f]{8}$/.test(id.slice(KEY_KEPT)) &&
  cut.slice(0, KEY_KEPT) === id.slice(0, KEY_KEPT);

const machineAndThread = (node: string): readonly [string, string] => {
  const slash = node.indexOf("/");
  return slash === -1 ? ["", node] : [node.slice(0, slash), node.slice(slash + 1)];
};

/**
 * Whether the node id `asked` names the node `id`: the same id, or the same thread under the id a
 * skill from before sisyphuslabs/omo-harness-skill#87 gave its machine (`cutKey`) where the other carries deviceKey's. A thread
 * id names one thread, so that shorter match never takes another machine's node.
 */
export const sameNode = (asked: string, id: string): boolean => {
  if (asked === id) return true;
  const [machine, thread] = machineAndThread(asked);
  const [other, own] = machineAndThread(id);
  return isThreadId(thread) && thread === own && (cutOf(machine, other) || cutOf(other, machine));
};

/**
 * This machine's id in node ids: FAP_DRIVERS_MACHINE, else the host name, whole, under the
 * machine-id rule (`deviceKey`), so every node id it starts is an address.
 */
export const machineId = (env: Env, host = hostname()): string =>
  deviceKey(set(hostSetting(env, "FAP_DRIVERS_MACHINE")) ?? host);

export const nodeId = (machine: string, thread: string): string => `${machine}/${thread}`;

const capped = (ancestors: readonly string[], truncated = false) =>
  ancestors.length > ANCESTORS_CAP
    ? { ancestors: ancestors.slice(-ANCESTORS_CAP), truncated: true }
    : { ancestors, truncated };

/** The origin of a thread written before origins were recorded, derived from `parent_thread`. */
export const legacyOrigin = (record: ThreadRecord, machine: string): Origin => {
  const self = nodeId(machine, record.thread);
  const parent = record.parent_thread === undefined ? undefined : `session:${record.parent_thread}`;
  return {
    by: { kind: "legacy", id: parent ?? self, machine },
    ...(parent === undefined ? {} : { parent }),
    root: parent ?? self,
    ancestors: parent === undefined ? [] : [parent],
    truncated: false,
    via: "local",
    recorded_at: record.created_at,
  };
};

// The creating thread's own record, when it lives in this state folder. A record that cannot be
// read leaves the chain starting at that thread, which is still the right parent.
const creatingRecord = async (
  settings: Settings,
  thread: string,
): Promise<ThreadRecord | undefined> => {
  if (!isThreadId(thread)) return undefined;
  try {
    return await readRecord(threadPath(settings.stateDir, thread));
  } catch (error) {
    if (error instanceof CorruptStateError) return undefined;
    throw error;
  }
};

export const extendOrigin = (
  by: Creator,
  above: Origin | undefined,
  via: Origin["via"],
  recorded_at = now(),
): Origin => ({
  by,
  parent: by.id,
  root: above?.root ?? by.id,
  ...capped([...(above?.ancestors ?? []), by.id], above?.truncated),
  via,
  recorded_at,
});

/**
 * Who is creating a thread right now: the harness thread this process runs in, else the omo
 * session, else the herdr-core terminal, else the process itself. A process creator makes the
 * thread a root, whose `root` the create fills with the thread's own node id (`root` is empty
 * until then).
 */
export const callerOrigin = async (
  settings: Settings,
  opts: { readonly via: Origin["via"] },
): Promise<Origin> => {
  const { env } = settings;
  const machine = machineId(env);
  const thread = set(hostSetting(env, "FAP_DRIVERS_THREAD"));
  if (thread !== undefined) {
    const id = nodeId(machine, thread);
    const record = await creatingRecord(settings, thread);
    if (record === undefined) {
      return extendOrigin({ kind: "harness_thread", id, machine }, undefined, opts.via);
    }
    const above = record.origin ?? legacyOrigin(record, machine);
    const by: Creator = { kind: "harness_thread", id, machine, harness: record.harness };
    return extendOrigin(by, above, opts.via);
  }
  const session = set(env["PI_SESSION_ID"]);
  if (session !== undefined) {
    const id = `session:${session}`;
    const session_file = set(env["PI_SESSION_FILE"]);
    const by: Creator = {
      kind: "omo_session",
      id,
      machine,
      ...(session_file === undefined ? {} : { session_file }),
    };
    return extendOrigin(by, undefined, opts.via);
  }
  const terminal = set(env["HC_TERMINAL_ID"]);
  if (terminal !== undefined) {
    const id = `terminal:${terminal}@${machine}`;
    return extendOrigin({ kind: "terminal", id, machine }, undefined, opts.via);
  }
  return {
    by: {
      kind: "process",
      id: `process:${process.ppid}@${machine}`,
      machine,
      pid: process.pid,
      ppid: process.ppid,
      command: basename(process.argv0),
    },
    root: "",
    ancestors: [],
    truncated: false,
    via: opts.via,
    recorded_at: now(),
  };
};

/** The origin a create records for the thread `node`: a root's `root` is the thread itself. */
export const rooted = (origin: Origin, node: string): Origin =>
  origin.root === "" ? { ...origin, root: node } : origin;

const refuse = (what: string): never => {
  throw new Refusal("invalid_arguments", `origin ${what}.`);
};

const optionalText = (json: Json, key: string): string | undefined => {
  const value = json[key];
  if (value === undefined) return undefined;
  return asText(value) ?? refuse(`.${key} must be a string`);
};

const optionalCount = (json: Json, key: string): number | undefined => {
  const value = json[key];
  if (value === undefined) return undefined;
  return asNumber(value) ?? refuse(`.${key} must be a number`);
};

const parseCreator = (value: unknown): Creator => {
  if (!isRecord(value)) return refuse(".by must be an object");
  const kind = CREATOR_KINDS.find((candidate) => candidate === value["kind"]);
  const id = asText(value["id"]);
  const machine = asText(value["machine"]);
  if (kind === undefined) return refuse(`.by.kind must be one of ${CREATOR_KINDS.join(", ")}`);
  if (id === undefined || machine === undefined) return refuse(".by needs id and machine");
  const harness = optionalText(value, "harness");
  const session_file = optionalText(value, "session_file");
  const pid = optionalCount(value, "pid");
  const ppid = optionalCount(value, "ppid");
  const command = optionalText(value, "command");
  return {
    kind,
    id,
    machine,
    ...(harness === undefined ? {} : { harness }),
    ...(session_file === undefined ? {} : { session_file }),
    ...(pid === undefined ? {} : { pid }),
    ...(ppid === undefined ? {} : { ppid }),
    ...(command === undefined ? {} : { command }),
  };
};

/** Reads an origin handed over by a caller or kept in a record; throws invalid_arguments. */
export const parseOrigin = (json: Json): Origin => {
  const by = parseCreator(json["by"]);
  const parent = optionalText(json, "parent");
  const root = asText(json["root"]) ?? refuse(".root must be a string");
  const ancestors = json["ancestors"];
  if (!Array.isArray(ancestors) || !ancestors.every((item) => typeof item === "string")) {
    return refuse(".ancestors must be a list of strings");
  }
  const truncated = json["truncated"];
  if (typeof truncated !== "boolean") return refuse(".truncated must be true or false");
  const via = VIAS.find((candidate) => candidate === json["via"]);
  if (via === undefined) return refuse(`.via must be one of ${VIAS.join(", ")}`);
  const recorded_at = asText(json["recorded_at"]) ?? refuse(".recorded_at must be a string");
  return {
    by,
    ...(parent === undefined ? {} : { parent }),
    root,
    ...capped(ancestors.map(String), truncated),
    via,
    recorded_at,
  };
};

/** An origin kept in a state file: absent, or one parseOrigin reads; anything else is corrupt. */
export const storedOrigin = (value: unknown, path: string): Origin | undefined => {
  if (value === undefined) return undefined;
  try {
    if (isRecord(value)) return parseOrigin(value);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
  }
  throw new CorruptStateError(path, "holds an origin that is not one");
};
