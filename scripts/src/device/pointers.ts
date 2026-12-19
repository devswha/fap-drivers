import { constants } from "node:fs";
import { lutimes, mkdir, open, readdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { withExistingLock, withPointerLock } from "./pointer-lock.ts";
import {
  asNumber,
  asText,
  CorruptStateError,
  hasCode,
  now,
  readJson,
  writeJson,
  type Json,
} from "../core/disk/files.ts";
import { storedOrigin, type Origin } from "../core/thread-store/origin.ts";
import { Refusal } from "../core/primitives/result.ts";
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
  /** Stable tools receiver; device retains the original spelling for its create claim. */
  readonly receiver?: string;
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
  /** The first turn id opened on create, used as an inclusive pre-cursor outage replay bound. */
  readonly first_turn?: string;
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

/** The scope a caller owns a pointer in while it changes it (writers.ts); not a folder it writes. */
export const pointerDir = (stateDir: string, id: string): string => join(remotesDir(stateDir), id);

// A pointer's public name, `remotes/<id>.json`, is created once, as a link to its record inside
// its own folder. A change replaces that record, never the name, so a name removed while a change
// is in flight stays removed. A name written before the link (a plain file) still reads; once
// changed, its record in the folder is the one read.
const fileOf = (stateDir: string, id: string): string => join(remotesDir(stateDir), `${id}.json`);
const recordOf = (stateDir: string, id: string): string => join(pointerDir(stateDir, id), "record");
const cursorFile = (stateDir: string, id: string): string =>
  join(pointerDir(stateDir, id), "watch-cursor.json");

const readStored = async (stateDir: string, id: string): Promise<Pointer | undefined> => {
  const path = fileOf(stateDir, id);
  const anchor = await readJson(path);
  if (anchor === undefined) return undefined;
  return parsePointer(id, (await readJson(recordOf(stateDir, id))) ?? anchor, path);
};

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
  const first_turn = asText(json["first_turn"]);
  const fields: PointerFields = {
    id,
    device,
    harness,
    name,
    idempotency_key,
    state,
    last_seen,
    ...(thread === undefined ? {} : { thread }),
    ...(typeof json["receiver"] === "string" && { receiver: json["receiver"] }),
    ...(alias === undefined ? {} : { alias }),
    ...(origin === undefined ? {} : { origin }),
    ...(model === undefined ? {} : { model }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(created_at === undefined ? {} : { created_at }),
    ...(fingerprint === undefined ? {} : { fingerprint }),
    ...(json["fork"] === true && { fork: true }),
    ...(first_turn === undefined ? {} : { first_turn }),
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
  const found = await Promise.all(ids.map((id) => readStored(stateDir, id)));
  return found.filter((pointer) => pointer !== undefined).sort((a, b) => a.id.localeCompare(b.id));
};

export const savePointer = async (stateDir: string, pointer: Pointer): Promise<void> => {
  const { id, ...fields } = pointer;
  await mkdir(pointerDir(stateDir, id), { recursive: true });
  await writeJson(recordOf(stateDir, id), fields);
  try {
    await symlink(join(id, "record"), fileOf(stateDir, id));
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
};

export const readPointer = (stateDir: string, id: string): Promise<Pointer | undefined> =>
  readStored(stateDir, id);

/** Returns the last event seq persisted for a watched pointer, if any. */
export const readWatchCursor = async (
  stateDir: string,
  id: string,
): Promise<number | undefined> => {
  const json = await readJson(cursorFile(stateDir, id));
  return asNumber(json?.["seq"]);
};

/** Persists the latest delivered seq inside an existing pointer directory without recreating a removed one. */
export const writeWatchCursor = async (
  stateDir: string,
  id: string,
  seq: number,
): Promise<void> => {
  try {
    await writeJson(cursorFile(stateDir, id), { seq, updated_at: now() });
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
};

// Replaces an existing pointer's record while its name is held open: a name already removed
// gives ENOENT and nothing is written. The name's own times are touched afterwards, so a watch on
// the pointers' folder sees the change; touching never creates it.
const rewritePointer = async (stateDir: string, pointer: Pointer): Promise<void> => {
  const { id, ...fields } = pointer;
  try {
    const anchor = await open(fileOf(stateDir, id), constants.O_RDONLY);
    try {
      try {
        await mkdir(pointerDir(stateDir, id));
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
      await writeJson(recordOf(stateDir, id), fields);
      const at = new Date();
      await lutimes(fileOf(stateDir, id), at, at);
    } finally {
      await anchor.close();
    }
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
};

/** Removes a pointer's record; its key stays claimed unless `release` (pointer-claims.ts). */
export const removePointer = (stateDir: string, pointer: Pointer): Promise<void> =>
  withPointerLock(stateDir, pointer.id, async () => {
    await rm(fileOf(stateDir, pointer.id), { force: true });
    await rm(pointerDir(stateDir, pointer.id), { recursive: true, force: true });
  });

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
  withExistingLock(stateDir, pointer.id, async () => {
    const current = await readPointer(stateDir, pointer.id);
    if (current !== undefined)
      await rewritePointer(stateDir, {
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
  const exact =
    pointers.find((pointer) => pointer.id === target) ??
    one(
      pointers.filter((pointer) => pointer.thread === target),
      target,
    );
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
export const pointerAt = (pointers: readonly Pointer[], id: string): Pointer | undefined =>
  one(
    pointers.filter((pointer) => pointer.thread === id),
    id,
  );
