import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PRESETS } from "../../driver-kit/capabilities.ts";
import { CONTRACT_VERSION } from "../../driver-kit/contract.ts";
import { asNumber, asText, asTexts, hasCode, readJson, type Json } from "../disk/files.ts";
import { isThreadId, compareTurnIds, isTurnId, ThreadId, TurnId } from "../primitives/ids.ts";
import { identify, type Liveness } from "../process/lock.ts";
import { threadPath, type ThreadRecord } from "../thread-store/store.ts";
import { FINAL } from "../thread-store/turns.ts";

// Reads one thread of an omo-agy state folder and decides whether it may move. Nothing here
// writes, so a dry run and a real run judge a thread the same way.

export type AgyLiveness = Pick<Liveness, "alive" | "now" | "startedAt">;

export type SourceTurn = {
  readonly id: TurnId;
  readonly message: string;
  readonly model?: string;
  readonly summary?: string;
  readonly created_at: string;
  readonly result?: Json;
  readonly claim?: Json;
  /** agy's stdout for the turn, which omo-agy kept as the turn's events.ndjson. */
  readonly raw: string;
  readonly stderr: string;
};

/** A thread the importer leaves where it is, with the reason it reports. */
export class Unmovable extends Error {}

// omo-agy counts a launched runner as live for this long before it has written its pid.
const LAUNCH_GRACE_MS = 30_000;

export const listed = async (dir: string): Promise<string[]> => {
  try {
    return await readdir(dir);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
};

const readText = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
};

const textOf = (json: Json, key: string, what: string): string => {
  const value = asText(json[key]);
  if (value === undefined) throw new Unmovable(`${what} has no ${key}`);
  return value;
};

/** The fap-drivers record the thread at `dir` becomes, kept in `to` under the same id. */
export const recordOf = async (
  dir: string,
  to: string,
  binary: string | undefined,
): Promise<ThreadRecord> => {
  const json = await readJson(join(dir, "thread.json"));
  if (json === undefined) throw new Unmovable("it has no thread.json");
  const thread = textOf(json, "thread", "thread.json");
  const preset = PRESETS.find((candidate) => candidate === json["permission_preset"]);
  if (!isThreadId(thread) || preset === undefined) {
    throw new Unmovable("its thread.json is not an omo-agy thread record");
  }
  const target = threadPath(to, ThreadId(thread));
  const optional = (key: "alias" | "parent_thread" | "closed_at") => {
    const value = asText(json[key]);
    return value === undefined ? {} : { [key]: value };
  };
  return {
    thread: ThreadId(thread),
    name: textOf(json, "name", "thread.json"),
    harness: "agy",
    driver: { id: "agy", origin: "builtin", contract_version: CONTRACT_VERSION },
    cwd: textOf(json, "cwd", "thread.json"),
    workspace: textOf(json, "workspace", "thread.json"),
    model: textOf(json, "model", "thread.json"),
    permission_preset: preset,
    add_dirs: asTexts(json["add_dirs"]),
    extra_args: [],
    handed_skills: asNumber(json["handed_skills"]) ?? 0,
    memory_dirs: asTexts(json["memory_dirs"]),
    created_at: textOf(json, "created_at", "thread.json"),
    updated_at: textOf(json, "updated_at", "thread.json"),
    ...(binary === undefined ? {} : { binary }),
    ...optional("alias"),
    ...optional("parent_thread"),
    ...optional("closed_at"),
    ...(existsSync(join(dir, "schema.json"))
      ? { json_schema_path: join(target, "schema.json") }
      : {}),
    ...(existsSync(join(dir, "handover")) ? { handover_dir: join(target, "handover") } : {}),
  };
};

const readTurn = async (dir: string, id: TurnId): Promise<SourceTurn> => {
  const at = join(dir, "turns", id);
  const request = await readJson(join(at, "request.json"));
  if (request === undefined) throw new Unmovable(`turn ${id} has no request.json`);
  const result = await readJson(join(at, "result.json"));
  if (result !== undefined && !FINAL.some((status) => status === result["status"])) {
    throw new Unmovable(`turn ${id} ended with a status this skill does not know`);
  }
  const claim = await readJson(join(at, "claim.json"));
  const model = asText(request["model"]);
  const summary = asText(request["summary"]);
  return {
    id,
    message: textOf(request, "message", `turn ${id}`),
    created_at: textOf(request, "created_at", `turn ${id}`),
    ...(model === undefined ? {} : { model }),
    ...(summary === undefined ? {} : { summary }),
    ...(result === undefined ? {} : { result }),
    ...(claim === undefined ? {} : { claim }),
    raw: (await readText(join(at, "events.ndjson"))) ?? "",
    stderr: (await readText(join(at, "stderr.log"))) ?? "",
  };
};

export const readTurns = async (dir: string): Promise<SourceTurn[]> => {
  const ids = (await listed(join(dir, "turns"))).filter(isTurnId).sort(compareTurnIds);
  return Promise.all(ids.map((id) => readTurn(dir, TurnId(id))));
};

// A turn still in flight belongs to omo-agy's runner: one is working it, or will take it. A
// claimed turn whose runner died moves, and reads `lost` until a runner here recovers it.
export const checkSettled = async (
  dir: string,
  turns: readonly SourceTurn[],
  liveness: AgyLiveness,
): Promise<void> => {
  const lock = await readJson(join(dir, "runner.json"));
  const pid = asNumber(lock?.["pid"]);
  const at = asText(lock?.["at"]);
  const live =
    pid === undefined
      ? at !== undefined && liveness.now() - Date.parse(at) < LAUNCH_GRACE_MS
      : (await identify(pid, undefined, { ...liveness, startedAt: liveness.startedAt })) !== "gone";
  if (lock !== undefined && live) {
    throw new Unmovable(`its omo-agy runner is still working (pid ${pid ?? "not yet written"})`);
  }
  const queued = turns.find((turn) => turn.result === undefined && turn.claim === undefined);
  if (queued !== undefined) throw new Unmovable(`turn ${queued.id} is queued`);
};
