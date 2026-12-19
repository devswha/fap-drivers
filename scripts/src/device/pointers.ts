import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { identify, isAlive, processStart } from "../core/lock.ts";
import { watchPaths } from "../core/tail.ts";
import {
  asText,
  CorruptStateError,
  hasCode,
  readJson,
  writeJson,
  type Json,
} from "../core/files.ts";
import { storedOrigin, type Origin } from "../core/origin.ts";
import { Refusal } from "../core/result.ts";
import { TRANSPORTS, type Transport } from "./reach.ts";

export const POINTER_STATES = ["pending", "open", "gone"] as const;
export type PointerState = (typeof POINTER_STATES)[number];

/**
 * A write-ahead routing record for a thread that lives on another machine. It is written
 * `pending` before the remote create, which carries the same idempotency key, so a create whose
 * reply was lost is found again by repeating it.
 */
type PointerFields = {
  /** The local id: the record's file name, never written into it. */
  readonly id: string;
  /** The thread's id on the device, set once the device has answered the create. */
  readonly thread?: string;
  readonly device: string;
  readonly harness: string;
  readonly name: string;
  readonly alias?: string;
  readonly idempotency_key: string;
  readonly state: PointerState;
  /** When the device last answered a call about this thread. */
  readonly last_seen: string | null;
  /** Who created the thread; kept here for a thread no state folder of this SDK holds. */
  readonly origin?: Origin;
  /** What the create knew of a thread kept elsewhere, for a fleet row when nothing is asked. */
  readonly model?: string;
  readonly cwd?: string;
  readonly created_at?: string;
  /** What the create asked for, so a later create of its key with other arguments is refused. */
  readonly fingerprint?: string;
  readonly fork?: true;
};

/** A thread another machine keeps, reached through herdr-core or ssh. */
export type ReachPointer = PointerFields & {
  readonly kind: "reach";
  readonly reach: Transport;
};

/** An omo thread the caller's thread tools created; every call on it goes back to those tools. */
export type ToolsPointer = PointerFields & { readonly kind: "omo-threads" };

export type Pointer = ReachPointer | ToolsPointer;

export const isReachPointer = (pointer: Pointer): pointer is ReachPointer =>
  pointer.kind === "reach";
export const isToolsPointer = (pointer: Pointer): pointer is ToolsPointer =>
  pointer.kind === "omo-threads";

const PREFIX_MIN = 8;

export const remotesDir = (stateDir: string): string => join(stateDir, "remotes");

const fileOf = (stateDir: string, id: string): string => join(remotesDir(stateDir), `${id}.json`);

const parsePointer = (id: string, json: Json, path: string): Pointer => {
  const device = asText(json["device"]);
  const harness = asText(json["harness"]);
  const name = asText(json["name"]);
  const idempotency_key = asText(json["idempotency_key"]);
  const reach = TRANSPORTS.find((transport) => transport === json["reach"]);
  // A record written before the thread-tools kind existed has no `kind` and is a reach pointer.
  const tools = json["kind"] === "omo-threads";
  const state = POINTER_STATES.find((candidate) => candidate === json["state"]);
  const last_seen = json["last_seen"];
  if (
    device === undefined ||
    harness === undefined ||
    name === undefined ||
    idempotency_key === undefined ||
    (reach === undefined && !tools) ||
    state === undefined ||
    !(last_seen === null || typeof last_seen === "string")
  ) {
    throw new CorruptStateError(path, "is not a device pointer");
  }
  const thread = asText(json["thread"]);
  const alias = asText(json["alias"]);
  const origin = storedOrigin(json["origin"], path);
  const model = asText(json["model"]);
  const cwd = asText(json["cwd"]);
  const created_at = asText(json["created_at"]);
  const fingerprint = asText(json["fingerprint"]);
  const fields: PointerFields = {
    id,
    device,
    harness,
    name,
    idempotency_key,
    state,
    last_seen,
    ...(thread === undefined ? {} : { thread }),
    ...(alias === undefined ? {} : { alias }),
    ...(origin === undefined ? {} : { origin }),
    ...(model === undefined ? {} : { model }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(created_at === undefined ? {} : { created_at }),
    ...(fingerprint === undefined ? {} : { fingerprint }),
    ...(json["fork"] === true && { fork: true }),
  };
  if (reach === undefined) return { ...fields, kind: "omo-threads" };
  return { ...fields, kind: "reach", reach };
};

/** Every pointer of the state folder, oldest first (local ids are time-ordered). */
export const loadPointers = async (stateDir: string): Promise<Pointer[]> => {
  let names: string[];
  try {
    names = await readdir(remotesDir(stateDir));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
  const ids = names.filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5));
  const found = await Promise.all(
    ids.map(async (id) => {
      const path = fileOf(stateDir, id);
      const json = await readJson(path);
      return json === undefined ? undefined : parsePointer(id, json, path);
    }),
  );
  return found.filter((pointer) => pointer !== undefined).sort((a, b) => a.id.localeCompare(b.id));
};

export const savePointer = async (stateDir: string, pointer: Pointer): Promise<void> => {
  const { id, ...fields } = pointer;
  await mkdir(remotesDir(stateDir), { recursive: true });
  await writeJson(fileOf(stateDir, id), fields);
};

export const readPointer = async (stateDir: string, id: string): Promise<Pointer | undefined> => {
  const path = fileOf(stateDir, id);
  const json = await readJson(path);
  return json === undefined ? undefined : parsePointer(id, json, path);
};

// Every change of a pointer record, and its removal, holds this lock: an answer that started
// before a close can then never write the record back once the close removed it. A lock whose
// holder died is taken over.
// The locks live in a folder of their own: a watch on the pointer folder (`watch --all`) sees a
// pointer change, never a lock taken or given back.
// This process's start time, looked up once: every lock it takes names it.
let started: Promise<string | undefined> | undefined;
const ownStart = (): Promise<string | undefined> => (started ??= processStart(process.pid));

export const takePointerLock = async (stateDir: string, id: string) => {
  const locks = join(remotesDir(stateDir), "locks");
  const lock = join(locks, id);
  await mkdir(locks, { recursive: true });
  const changes = watchPaths([locks], 50);
  try {
    for (;;) {
      try {
        await mkdir(lock);
        break;
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
      // The holder is named by pid and start time, so a pid used again by another process never
      // keeps a lock its first owner left behind; a lock from before start times names a pid only.
      const [pid = "", started_at] = (
        await readFile(join(lock, "pid"), "utf8").catch(() => "")
      ).split("\n");
      const holder = Number(pid);
      const gone =
        holder > 0 &&
        (started_at === undefined || started_at === ""
          ? !isAlive(holder)
          : (await identify(holder, started_at)) === "gone");
      if (gone) await rm(lock, { recursive: true, force: true });
      else await changes.next();
    }
  } finally {
    changes.close();
  }
  await writeFile(join(lock, "pid"), [String(process.pid), (await ownStart()) ?? ""].join("\n"));
  return () => rm(lock, { recursive: true, force: true });
};

export const withPointerLock = async <T>(stateDir: string, id: string, run: () => Promise<T>) => {
  const release = await takePointerLock(stateDir, id);
  try {
    return await run();
  } finally {
    await release();
  }
};

/** Removes a pointer's record; its key stays claimed unless `release` (pointer-claims.ts). */
export const removePointer = (stateDir: string, pointer: Pointer): Promise<void> =>
  withPointerLock(stateDir, pointer.id, () => rm(fileOf(stateDir, pointer.id), { force: true }));

/**
 * Records what an answer said about a pointer's thread, onto the record as it is now. A pointer
 * removed meanwhile (its thread closed) stays removed: an answer that started before is stale.
 */
export const refreshPointer = (
  stateDir: string,
  pointer: Pointer,
  seen: Partial<Omit<PointerFields, "id">>,
  initialName?: string,
): Promise<void> =>
  withPointerLock(stateDir, pointer.id, async () => {
    const current = await readPointer(stateDir, pointer.id);
    if (current !== undefined)
      await savePointer(stateDir, {
        ...current,
        ...seen,
        ...(current.thread === undefined && initialName !== undefined ? { name: initialName } : {}),
      });
  });

const one = (matches: readonly Pointer[], target: string): Pointer | undefined => {
  const [only, ...others] = matches;
  if (others.length === 0) return only;
  throw new Refusal("ambiguous_target", `"${target}" matches ${matches.length} device threads.`, {
    next_action: "Pass one candidate's thread value.",
    details: { candidates: matches.map(({ device, thread, name }) => ({ device, thread, name })) },
  });
};

/** The pointer `target` names: its local id, device thread id, alias, name or an id prefix. */
export const findPointer = (pointers: readonly Pointer[], target: string): Pointer | undefined => {
  const live = pointers.filter((pointer) => pointer.state !== "gone");
  const exact = pointers.find((pointer) => pointer.id === target || pointer.thread === target);
  if (exact !== undefined) return exact;
  const prefixed = (pointer: Pointer): boolean =>
    pointer.id.startsWith(target) || pointer.thread?.startsWith(target) === true;
  return (
    one(
      live.filter((pointer) => pointer.alias === target),
      target,
    ) ??
    one(
      live.filter((pointer) => pointer.name === target),
      target,
    ) ??
    (target.length >= PREFIX_MIN ? one(pointers.filter(prefixed), target) : undefined)
  );
};

/** The pointer for a `<device>/<thread>` address, when this machine created that thread. */
export const pointerAt = (
  pointers: readonly Pointer[],
  device: string,
  thread: string,
): Pointer | undefined => {
  const onDevice = pointers.filter((pointer) => pointer.device === device);
  return (
    onDevice.find((pointer) => pointer.thread === thread) ??
    (thread.length >= PREFIX_MIN
      ? one(
          onDevice.filter((pointer) => pointer.thread?.startsWith(thread) === true),
          thread,
        )
      : undefined)
  );
};
