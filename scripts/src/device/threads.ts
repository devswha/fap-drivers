import { readSources, settled, type Machine, type Sources } from "./machines.ts";
import { withOperation } from "../core/receipts/operation.ts";
import { selecting } from "../core/process/writers.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { now } from "../core/disk/files.ts";
import { listThreads, type Listed, type ListParams } from "../core/calls/manage.ts";
import { Refusal } from "../core/primitives/result.ts";
import type { ThreadStatus, ThreadView } from "../core/views/views.ts";
import { decodeThreads, type DeviceThreadView } from "./decode.ts";
import {
  loadPointers,
  isReachPointer,
  isToolsPointer,
  refreshPointer,
  type Pointer,
  type PointerState,
} from "./pointers.ts";
import { listToolsRows } from "./tools-list.ts";
import { answered, linkTo } from "../link/link.ts";

/** A device thread as thread_list shows it: what the device said, or what was last known. */
export type DeviceRow = {
  /** `<device>/<thread>` once the device has answered the create, else the local pointer id. */
  readonly thread: string;
  /** Why `thread` is the local pointer id although the device answered: a qualified call refuses. */
  readonly reason?: "not_a_whole_id";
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

// One device's threads, or undefined when that device refused the list: it did not answer, or its
// route did (no transport here, no pipe, a skill there without `link serve`, a pipe that is not
// private). Each is that device's alone, so only its rows go stale.
const listOn = async (settings: Settings, device: string, all_scope: boolean) => {
  try {
    const reply = await linkTo(settings, device).call("thread_list", {
      all_scope,
      state: ["running", "idle", "archived"],
    });
    return decodeThreads(device, answered(reply));
  } catch (error) {
    if (error instanceof Refusal) return undefined;
    throw error;
  }
};

// One device's threads, or undefined when its machine cannot be resolved (a name two relay devices
// share, a host that could not be asked), is reached through the relay alone, or refuses the list.
const listedBy = async (
  settings: Settings,
  sources: Sources,
  device: string,
  all_scope: boolean,
): Promise<readonly DeviceThreadView[] | undefined> => {
  let owner: Machine;
  try {
    owner = await settled(settings, sources, device);
  } catch (error) {
    if (error instanceof Refusal) return undefined;
    throw error;
  }
  return owner.reach === undefined ? undefined : listOn(settings, owner.reach, all_scope);
};

// Every device's threads, each device resolved on its own over the lists read once for them all.
const listsOf = async (settings: Settings, devices: readonly string[], all_scope: boolean) => {
  if (devices.length === 0) return new Map<string, readonly DeviceThreadView[] | undefined>();
  const sources = await readSources(settings);
  return new Map(
    await Promise.all(
      devices.map(
        async (device) => [device, await listedBy(settings, sources, device, all_scope)] as const,
      ),
    ),
  );
};

// Asks each device once. A device that answers refreshes its pointers, and a thread it no longer
// lists is gone; a device that cannot be resolved or refuses the list leaves its rows stale, and
// the other devices' rows as they are. Only this machine's own failures fail the list.
export const deviceRows = async (settings: Settings, params: ListParams): Promise<DeviceRow[]> => {
  const every = await loadPointers(settings.stateDir);
  return withOperation(settings, { pointers: every.map((pointer) => pointer.id) }, async () => {
    const pointers = every.filter(isReachPointer);
    const devices = [...new Set(pointers.map((pointer) => pointer.device))];
    const lists = await listsOf(settings, devices, params.all_scope === true);
    const wanted = params.state ?? ["running", "idle"];
    const rows: DeviceRow[] = [];
    for (const pointer of pointers) {
      const listed = lists.get(pointer.device);
      const known = listed?.some((view) => view.thread === pointer.thread) === true;
      // A narrow list may omit an existing thread in another workspace.
      if (
        params.all_scope !== true &&
        listed !== undefined &&
        pointer.thread !== undefined &&
        !known
      )
        continue;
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
  });
};

/** Local threads and device threads in one list. */
export type Listing = Omit<Listed, "threads"> & {
  readonly threads: readonly (ThreadView | DeviceRow)[];
};

/** Every thread this machine knows: its own, then the device threads it created. */
export const listKnown = async (settings: Settings, params: ListParams): Promise<Listing> => {
  return selecting(settings.stateDir, async () => {
    const own = await listThreads(settings, params);
    return { ...own, threads: [...own.threads, ...(await deviceRows(settings, params))] };
  });
};

/** The threads `device` lists, as that machine sees them, addressed as `<device>/<thread>`. */
export const listOnDevice = async (
  settings: Settings,
  device: string,
  params: ListParams,
): Promise<Listing> => {
  const answer = answered(await linkTo(settings, device).call("thread_list", params));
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
