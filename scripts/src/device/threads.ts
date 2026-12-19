import type { CreateInput } from "../core/create-params.ts";
import type { Settings } from "../core/env.ts";
import { now } from "../core/files.ts";
import { listThreads, type Listed, type ListParams } from "../core/manage.ts";
import { cached, Refusal } from "../core/result.ts";
import { checkDevice } from "../core/target.ts";
import type { ThreadStatus, ThreadView } from "../core/views.ts";
import { decodeAs, decodeThreads, type DeviceCreated, type DeviceThreadView } from "./decode.ts";
import {
  loadPointers,
  isReachPointer,
  isToolsPointer,
  refreshPointer,
  type Pointer,
  type PointerState,
} from "./pointers.ts";
import { listToolsRows } from "./tools-list.ts";
import { recordAlias } from "../core/lineage.ts";
import { callerOrigin, nodeId, rooted } from "../core/origin.ts";
import { transportOf } from "./reach.ts";
import { callOn, refusedOrigin, withParent } from "./remote.ts";
import { createFingerprint, createAnswer, ownPointer } from "./create-pointer.ts";

export type DeviceThread = DeviceCreated & {
  readonly pointer: string;
  readonly idempotency_key: string;
};

/** A device thread as thread_list shows it: what the device said, or what was last known. */
export type DeviceRow = {
  /** `<device>/<thread>` once the device has answered the create, else the local pointer id. */
  readonly thread: string;
  readonly device: string;
  readonly name: string;
  readonly alias?: string;
  readonly harness: string;
  /** The pointer, its state and its last answer: set on a thread this machine created. */
  readonly pointer?: string;
  readonly state?: PointerState;
  readonly last_seen?: string | null;
  readonly status?: ThreadStatus;
  /** The device did not answer this list, so `status` is missing and the row may be out of date. */
  readonly stale?: true;
  readonly view?: DeviceThreadView;
};

// The pointer goes down before the call, so a create whose answer is lost on the way back is
// found by repeating it with the same idempotency key, which the pointer keeps.
export const createOnDevice = async (
  settings: Settings,
  input: CreateInput,
  device: string,
): Promise<DeviceThread> => {
  checkDevice(device);
  const key = input.idempotency_key ?? Bun.randomUUIDv7();
  const harness = input.harness ?? "";
  const owner = await ownPointer(
    settings,
    {
      id: Bun.randomUUIDv7(),
      kind: "reach",
      device,
      reach: transportOf(settings),
      harness,
      name: input.name ?? `${harness}-${key.slice(-8)}`,
      idempotency_key: key,
      state: "pending",
      last_seen: null,
      origin: input.origin ?? (await callerOrigin(settings, { via: transportOf(settings) })),
      fingerprint: createFingerprint(input, { kind: "reach", harness, device }),
      ...(input.fork_from !== undefined && { fork: true }),
      ...(input.alias === undefined ? {} : { alias: input.alias }),
    },
    input,
  );
  const { pointer } = owner;
  // Kept in the pointer, so a retry under the key sends the same name and origin.
  const name = input.name ?? `${harness}-${key.slice(-8)}`;
  const origin =
    pointer.origin ??
    input.origin ??
    (await callerOrigin(settings, { via: transportOf(settings) }));
  const params = await withParent(settings, {
    ...input,
    harness,
    name,
    idempotency_key: key,
    origin,
  });
  // A device whose skill predates origins refuses the field; it gets the create without it.
  const create = () =>
    callOn(settings, device, "thread_create", params).catch((error: unknown) => {
      if (!(error instanceof Refusal) || !refusedOrigin(error)) throw error;
      return callOn(settings, device, "thread_create", { ...params, origin: undefined });
    });
  const answer = await createAnswer(settings, owner, input.fork_from !== undefined, async () =>
    decodeAs("created", device, await create()),
  );
  const created = decodeAs("created", device, answer);
  // Onto the record as it is now: a close that removed it while this create ran keeps it removed.
  return cached({ ...created, pointer: pointer.id, idempotency_key: key }, async () => {
    await refreshPointer(settings.stateDir, pointer, {
      thread: created.thread.thread,
      state: "open",
      last_seen: now(),
    });
    const node = nodeId(device, created.thread.thread);
    await recordAlias(settings.stateDir, created.thread.thread, {
      node,
      origin: rooted(origin, node),
    });
  });
};

const rowOf = (pointer: Pointer, listed: readonly DeviceThreadView[] | undefined): DeviceRow => {
  const view = listed?.find((candidate) => candidate.thread === pointer.thread);
  return {
    thread: pointer.thread === undefined ? pointer.id : `${pointer.device}/${pointer.thread}`,
    pointer: pointer.id,
    device: pointer.device,
    name: pointer.name,
    harness: pointer.harness,
    state: pointer.state,
    last_seen: pointer.last_seen,
    ...(pointer.alias === undefined ? {} : { alias: pointer.alias }),
    ...(listed === undefined ? { stale: true } : {}),
    ...(view === undefined ? {} : { status: view.status, view }),
  };
};

const listOn = async (settings: Settings, device: string) => {
  try {
    const answer = await callOn(settings, device, "thread_list", {
      all_scope: true,
      state: ["running", "idle", "archived"],
    });
    return decodeThreads(device, answer);
  } catch (error) {
    if (error instanceof Refusal && error.body.code === "device_unavailable") return undefined;
    throw error;
  }
};

// Asks each device once. A device that answers refreshes its pointers, and a thread it no
// longer lists is gone; a device that does not answer leaves its rows stale.
export const deviceRows = async (settings: Settings, params: ListParams): Promise<DeviceRow[]> => {
  const every = await loadPointers(settings.stateDir);
  const pointers = every.filter(isReachPointer);
  const devices = [...new Set(pointers.map((pointer) => pointer.device))];
  const lists = new Map(
    await Promise.all(
      devices.map(async (device) => [device, await listOn(settings, device)] as const),
    ),
  );
  const wanted = params.state ?? ["running", "idle"];
  const rows: DeviceRow[] = [];
  for (const pointer of pointers) {
    const listed = lists.get(pointer.device);
    const known = listed?.some((view) => view.thread === pointer.thread) === true;
    const state =
      listed !== undefined && pointer.state === "open" && !known ? "gone" : pointer.state;
    const seen = { state, last_seen: now() };
    const fresh: Pointer = listed === undefined ? pointer : { ...pointer, ...seen };
    // Only what this list saw is written, onto the record as it is now (a rename since stays).
    if (fresh !== pointer) await refreshPointer(settings.stateDir, pointer, seen);
    const row = rowOf(fresh, listed);
    const shown =
      row.status === undefined
        ? row.state !== "gone" || wanted.includes("archived")
        : wanted.includes(row.status);
    if (shown) rows.push(row);
  }
  return [...rows, ...(await listToolsRows(settings, every.filter(isToolsPointer), params))];
};

/** Local threads and device threads in one list. */
export type Listing = Omit<Listed, "threads"> & {
  readonly threads: readonly (ThreadView | DeviceRow)[];
};

/** Every thread this machine knows: its own, then the device threads it created. */
export const listKnown = async (settings: Settings, params: ListParams): Promise<Listing> => {
  const own = await listThreads(settings, params);
  return { ...own, threads: [...own.threads, ...(await deviceRows(settings, params))] };
};

/** The threads `device` lists, as that machine sees them, addressed as `<device>/<thread>`. */
export const listOnDevice = async (
  settings: Settings,
  device: string,
  params: ListParams,
): Promise<Listing> => {
  const answer = await callOn(settings, device, "thread_list", params);
  const threads = decodeThreads(device, answer).map((view) => ({
    thread: `${device}/${view.thread}`,
    device,
    name: view.name,
    harness: view.harness,
    status: view.status,
    view,
    ...(view.alias === undefined ? {} : { alias: view.alias }),
  }));
  return { threads, scope: answer["scope"] === "all" ? "all" : "workspace" };
};
