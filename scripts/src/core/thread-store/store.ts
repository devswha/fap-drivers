import { exclusively } from "../process/writers.ts";
import { Refusal } from "../primitives/result.ts";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { checkSession } from "../redaction/publication.ts";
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
} from "../disk/files.ts";
import {
  type ConfigValues,
  type CreatingClient,
  type RequestsSetting,
  type SessionRef,
} from "../../driver-kit/contract.ts";
import {
  isCapabilities,
  LEVELS,
  PRESETS,
  type Capabilities,
  type Level,
  type Preset,
} from "../../driver-kit/capabilities.ts";
import type { DriverPin } from "../../driver-kit/registry.ts";
import { storedChecks, type CheckSpec } from "../checks/check-spec.ts";
import { heldServers, type HeldServer } from "../env-secrets/mcp-servers.ts";
import { storedPrompt, type ThreadPrompt } from "../content/system-prompt.ts";
import { isThreadId, ThreadId } from "../primitives/ids.ts";
import { storedOrigin, type Origin } from "./origin.ts";
import { requestsSetting } from "./request-setting.ts";
import { parsePin } from "./driver-pin.ts";
import { subagentLink, type SubagentLink } from "./subagent-link.ts";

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
  /** The skills the first message asked the agent to activate, sent again until it receives them (code-yeongyu/fap-drivers#6). */
  readonly skills?: readonly string[];
  readonly skill_line?: string;
  readonly default_skills?: readonly string[];
  readonly preamble?: string;
  readonly memory_dirs: readonly string[];
  readonly parent_thread?: string;
  /** Set on a child thread a harness started inside one of its parent's turns (fap#11). */
  readonly subagent?: SubagentLink;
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
  /** A caller named the thread (create or rename), so an agent that keeps titles is told it. */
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
  const subagent = subagentLink(json["subagent"]);
  const closing_at = asText(json["closing_at"]);
  const closed_at = asText(json["closed_at"]);
  const idempotency_key = asText(json["idempotency_key"]);
  const idempotency_fingerprint = asText(json["idempotency_fingerprint"]);
  const reasoning = LEVELS.find((level) => level === json["reasoning"]);
  const skills = asTexts(json["skills"]);
  const default_skills = asTexts(json["default_skills"]);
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
    ...(skills.length === 0 ? {} : { skills }),
    ...(typeof json["skill_line"] === "string" && { skill_line: json["skill_line"] }),
    ...(typeof json["preamble"] === "string" && { preamble: json["preamble"] }),
    ...(default_skills.length > 0 && { default_skills }),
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
    ...(subagent === undefined ? {} : { subagent }),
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
    throw new Refusal("unsupported", `${path}: mcp_servers is not entries holding handed names`, {
      details: { reason: "record_unsupported" },
    });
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

// The closing transition and every edit of an existing record share this scope.
// Never hold it across a driver hook: a close must be able to finish during reconfigure.
export const withRecord = <T>(
  state: string,
  thread: ThreadRecord["thread"],
  run: (record: ThreadRecord) => Promise<T>,
): Promise<T> => {
  const dir = threadPath(state, thread);
  return exclusively(
    join(state, "record-edits", thread),
    [dir],
    async () => undefined,
    async () => {
      const current = await readRecord(dir);
      if (current === undefined) throw new Refusal("not_found", `No thread is ${thread}.`);
      return run(current);
    },
  );
};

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

/** Forgets the stored session: the agent no longer has it, and the next turn opens a new one (code-yeongyu/fap-drivers#9). */
export const forgetSession = (threadDir: string): Promise<void> =>
  rm(sessionFile(threadDir), { force: true });

export const saveSession = (threadDir: string, ref: SessionRef): Promise<void> => {
  checkSession(ref);
  return writeJson(sessionFile(threadDir), ref);
};
