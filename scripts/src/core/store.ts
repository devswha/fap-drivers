import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { checkSession } from "./publication.ts";
import {
  asNumber,
  asText,
  asTexts,
  CorruptStateError,
  hasCode,
  isRecord,
  readJson,
  writeJson,
  type Json,
} from "./files.ts";
import {
  CONTRACT_VERSION,
  type ConfigValues,
  type CreatingClient,
  type RequestsSetting,
  type SessionRef,
} from "../driver/contract.ts";
import {
  isCapabilities,
  LEVELS,
  PRESETS,
  type Capabilities,
  type Level,
  type Preset,
} from "../driver/capabilities.ts";
import type { DriverPin } from "../driver/registry.ts";
import { storedChecks, type CheckSpec } from "./check-spec.ts";
import { heldServers, type HeldServer } from "./mcp-servers.ts";
import { storedPrompt, type ThreadPrompt } from "./system-prompt.ts";
import { isThreadId, ThreadId } from "./ids.ts";
import { storedOrigin, type Origin } from "./origin.ts";
import { requestsSetting } from "./request-setting.ts";

export type ThreadRecord = {
  readonly thread: ThreadId;
  readonly name: string;
  readonly alias?: string;
  readonly harness: string;
  readonly driver: DriverPin;
  /** The surface chosen at create, written once; absent on records written before surfaces. */
  readonly surface?: string;
  /**
   * What that surface's probe granted on the thread's binary at create (Surface.probe), kept for the
   * thread's life as its surface is; absent for a surface that probes nothing.
   */
  readonly capabilities?: Capabilities;
  /** The harness binary resolved when the thread was created; runners launch this one. */
  readonly binary?: string;
  /** The device a `relay` thread runs on; every runner and hook reaches it by this value. */
  readonly device?: string;
  /** The device name the create asked for, when the driver resolved it to another value. */
  readonly device_name?: string;
  readonly cwd: string;
  readonly workspace: string;
  readonly model: string;
  /** The level thread_create and thread_set_reasoning store; every launch reads it. */
  readonly reasoning?: Level;
  readonly permission_preset: Preset;
  readonly add_dirs: readonly string[];
  readonly extra_args: readonly string[];
  readonly handover_dir?: string;
  readonly handed_skills: number;
  readonly memory_dirs: readonly string[];
  readonly parent_thread?: string;
  /** Who created the thread, written once at create; absent on records written before. */
  readonly origin?: Origin;
  readonly json_schema_path?: string;
  /** The resources thread_create named in `writes`: no other live thread may name one of them. */
  readonly writes?: readonly string[];
  /** What the runner runs after every turn (check-spec.ts), each cwd resolved at create. */
  readonly checks?: readonly CheckSpec[];
  /** Who answers the harness's requests; absent, the preset at once. */
  readonly requests?: RequestsSetting;
  /** The agent's config options set with thread_config_set, applied from the next runner. */
  readonly config?: ConfigValues;
  /** The client that created the thread (thread_create({ client })). */
  readonly client?: CreatingClient;
  /** The MCP servers every session open sends, each secret only a handed name (mcp-servers.ts). */
  readonly mcp_servers?: readonly HeldServer[];
  /** The instructions every session open gives the agent. */
  readonly system_prompt?: ThreadPrompt;
  /** The thread adopted one of the agent's own sessions; its first runner replays that history. */
  readonly adopt?: true;
  /** A caller renamed the thread, so its name is one an agent that keeps titles is told. */
  readonly renamed?: true;
  readonly created_at: string;
  readonly updated_at: string;
  /** Set when a close starts; the thread takes no message from then on. */
  readonly closing_at?: string;
  /** Set once the close has finished its cleanup. */
  readonly closed_at?: string;
  /** The create's idempotency key and fingerprint, so a retry after a crash finds this thread. */
  readonly idempotency_key?: string;
  readonly idempotency_fingerprint?: string;
};

const configValues = (value: unknown): ConfigValues | undefined => {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string | boolean] =>
      typeof entry[1] === "string" || typeof entry[1] === "boolean",
  );
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
};

export const threadPath = (stateDir: string, thread: ThreadId): string =>
  join(stateDir, "threads", thread);

const recordFile = (threadDir: string): string => join(threadDir, "thread.json");

const ORIGINS = ["builtin", "external"] as const;

const parsePin = (value: unknown): DriverPin | undefined => {
  if (!isRecord(value)) return undefined;
  const id = asText(value["id"]);
  const origin = ORIGINS.find((candidate) => candidate === value["origin"]);
  if (id === undefined || origin === undefined || value["contract_version"] !== CONTRACT_VERSION) {
    return undefined;
  }
  const realpath = asText(value["realpath"]);
  const sha256 = asText(value["sha256"]);
  return {
    id,
    origin,
    contract_version: CONTRACT_VERSION,
    ...(realpath === undefined ? {} : { realpath }),
    ...(sha256 === undefined ? {} : { sha256 }),
  };
};

const creatingClient = (json: Json): CreatingClient => {
  const name = asText(json["name"]);
  const version = asText(json["version"]);
  const capabilities = json["capabilities"];
  return {
    ...(name === undefined ? {} : { name }),
    ...(version === undefined ? {} : { version }),
    ...(isRecord(capabilities) ? { capabilities } : {}),
  };
};

const parseRecord = (json: Json, path: string): ThreadRecord => {
  const thread = asText(json["thread"]);
  const harness = asText(json["harness"]);
  const driver = parsePin(json["driver"]);
  const name = asText(json["name"]);
  const cwd = asText(json["cwd"]);
  const workspace = asText(json["workspace"]);
  const model = asText(json["model"]);
  const created_at = asText(json["created_at"]);
  const updated_at = asText(json["updated_at"]);
  const preset = PRESETS.find((candidate) => candidate === json["permission_preset"]);
  if (
    thread === undefined ||
    !isThreadId(thread) ||
    harness === undefined ||
    driver === undefined ||
    name === undefined ||
    cwd === undefined ||
    workspace === undefined ||
    model === undefined ||
    created_at === undefined ||
    updated_at === undefined ||
    preset === undefined
  ) {
    throw new CorruptStateError(path, "is not a thread record");
  }
  const alias = asText(json["alias"]);
  const surface = asText(json["surface"]);
  const binary = asText(json["binary"]);
  const device = asText(json["device"]);
  const device_name = asText(json["device_name"]);
  const handover_dir = asText(json["handover_dir"]);
  const json_schema_path = asText(json["json_schema_path"]);
  const parent_thread = asText(json["parent_thread"]);
  const closing_at = asText(json["closing_at"]);
  const closed_at = asText(json["closed_at"]);
  const idempotency_key = asText(json["idempotency_key"]);
  const idempotency_fingerprint = asText(json["idempotency_fingerprint"]);
  const reasoning = LEVELS.find((level) => level === json["reasoning"]);
  const writes = asTexts(json["writes"]);
  const origin = storedOrigin(json["origin"], path);
  const checks = storedChecks(json["checks"], path);
  const requests = requestsSetting(json["requests"]);
  const config = configValues(json["config"]);
  const system_prompt = storedPrompt(json["system_prompt"]);
  const capabilities = isCapabilities(json["capabilities"]) ? json["capabilities"] : undefined;
  return {
    thread: ThreadId(thread),
    name,
    harness,
    driver,
    cwd,
    workspace,
    model,
    permission_preset: preset,
    add_dirs: asTexts(json["add_dirs"]),
    extra_args: asTexts(json["extra_args"]),
    handed_skills: asNumber(json["handed_skills"]) ?? 0,
    memory_dirs: asTexts(json["memory_dirs"]),
    created_at,
    updated_at,
    ...(alias === undefined ? {} : { alias }),
    ...(surface === undefined ? {} : { surface }),
    ...(capabilities === undefined ? {} : { capabilities }),
    ...(binary === undefined ? {} : { binary }),
    ...(device === undefined ? {} : { device }),
    ...(device_name === undefined ? {} : { device_name }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(handover_dir === undefined ? {} : { handover_dir }),
    ...(json_schema_path === undefined ? {} : { json_schema_path }),
    ...(writes.length === 0 ? {} : { writes }),
    ...(checks === undefined ? {} : { checks }),
    ...(requests === undefined ? {} : { requests }),
    ...(config === undefined ? {} : { config }),
    ...(json["adopt"] === true ? { adopt: true as const } : {}),
    ...(json["renamed"] === true ? { renamed: true as const } : {}),
    ...(isRecord(json["client"]) ? { client: creatingClient(json["client"]) } : {}),
    ...(json["mcp_servers"] === undefined
      ? {}
      : { mcp_servers: storedServers(json["mcp_servers"], path) }),
    ...(system_prompt === undefined ? {} : { system_prompt }),
    ...(parent_thread === undefined ? {} : { parent_thread }),
    ...(origin === undefined ? {} : { origin }),
    ...(closing_at === undefined ? {} : { closing_at }),
    ...(closed_at === undefined ? {} : { closed_at }),
    ...(idempotency_key === undefined ? {} : { idempotency_key }),
    ...(idempotency_fingerprint === undefined ? {} : { idempotency_fingerprint }),
  };
};

// Entries that hold anything but names are a record this version cannot run as written: never one
// whose servers are quietly left out of the session.
const storedServers = (value: unknown, path: string): readonly HeldServer[] => {
  const servers = heldServers(value);
  if (servers === undefined)
    throw new Error(`${path}: mcp_servers is not entries holding handed names`);
  return servers;
};

export const readRecord = async (threadDir: string): Promise<ThreadRecord | undefined> => {
  const path = recordFile(threadDir);
  const json = await readJson(path);
  return json === undefined ? undefined : parseRecord(json, path);
};

export const loadRecords = async (stateDir: string): Promise<ThreadRecord[]> => {
  const root = join(stateDir, "threads");
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
  const found = await Promise.all(names.map((name) => readRecord(join(root, name))));
  return found
    .filter((record) => record !== undefined)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
};

export const saveRecord = (stateDir: string, record: ThreadRecord): Promise<void> =>
  writeJson(recordFile(threadPath(stateDir, record.thread)), record);

const sessionFile = (threadDir: string): string => join(threadDir, "session.json");

export const readSession = async (threadDir: string): Promise<SessionRef | undefined> => {
  const json = await readJson(sessionFile(threadDir));
  const id = asText(json?.["id"]);
  if (id === undefined) return undefined;
  const file = asText(json?.["file"]);
  const cost_usd = asNumber(json?.["cost_usd"]);
  return {
    id,
    ...(file === undefined ? {} : { file }),
    ...(json?.["fork"] === true ? { fork: true } : {}),
    ...(cost_usd === undefined ? {} : { cost_usd }),
  };
};

export const saveSession = (threadDir: string, ref: SessionRef): Promise<void> => {
  checkSession(ref);
  return writeJson(sessionFile(threadDir), ref);
};
