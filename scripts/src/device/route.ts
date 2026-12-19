import type { Settings } from "../core/env.ts";
import { asText, isRecord, now, type Json } from "../core/files.ts";
import { cached, cachedRefusal, Refusal } from "../core/result.ts";
import { loadRecords } from "../core/store.ts";
import { checkDevice, findThread, isDeviceName, locate, parseAddress } from "../core/target.ts";
import { decodeAs, type DeviceClosed } from "./decode.ts";
import { retirePointer } from "./pointer-claims.ts";
import { findPointer, loadPointers, pointerAt, refreshPointer, type Pointer } from "./pointers.ts";
import { deliveryUnknown, outcomeOf, type Op } from "./omo-outcome.ts";
import { callOn, readOn } from "./remote.ts";

/** Where a call about a thread goes when the thread lives on another machine. */
export type Route = {
  readonly device: string;
  /** The thread's id (or a prefix of it) on the device. */
  readonly thread: string;
  readonly pointer?: Pointer;
};

const unresolved = (pointer: Pointer): Refusal =>
  new Refusal("device_unavailable", `The create on ${pointer.device} never answered.`, {
    next_action: `Repeat thread_create with idempotency_key "${pointer.idempotency_key}" and the same device.`,
    details: {
      device: pointer.device,
      pointer: pointer.id,
      last_seen: pointer.last_seen,
      ...(pointer.fork && { reason: "fork_indeterminate" }),
    },
  });

const onDevice = (pointers: readonly Pointer[], device: string, thread: string): Route => {
  const pointer = pointerAt(pointers, device, thread);
  return {
    device,
    thread: pointer?.thread ?? thread,
    ...(pointer === undefined ? {} : { pointer }),
  };
};

// A relay thread is stored locally on this machine, so calls on `device(name)` for a thread it
// created there stay local instead of forwarding through the reach.
const isLocalRelay = async (
  settings: Settings,
  device: string,
  target: string,
  all_scope: boolean | undefined,
): Promise<boolean> => {
  const relay = (await loadRecords(settings.stateDir)).filter(
    (record) => record.device !== undefined,
  );
  if (relay.length === 0) return false;
  const scope = { workspace: settings.workspace, all: all_scope === true };
  if (relay.some((record) => record.thread === target)) {
    findThread(relay, target, scope);
    return true;
  }
  const candidates = isDeviceName(device)
    ? relay.filter((record) => record.device === device)
    : relay;
  if (candidates.length === 0) return false;
  try {
    findThread(candidates, target, scope);
    return true;
  } catch (error) {
    if (error instanceof Refusal && error.body.code === "not_found") return false;
    throw error;
  }
};

/**
 * Where a call made on the client of `device` goes: to that machine, unless the thread is a
 * local relay thread created for it or is addressed as `<device>/<thread>`, which names its
 * machine from anywhere.
 */
export const routeOn = async (
  settings: Settings,
  device: string,
  target: string,
  all_scope?: boolean,
): Promise<Route | undefined> => {
  const address = parseAddress(target);
  const pointers = await loadPointers(settings.stateDir);
  if (address.device !== undefined) return onDevice(pointers, address.device, address.thread);
  if (await isLocalRelay(settings, device, address.thread, all_scope)) return undefined;
  return onDevice(pointers, checkDevice(device), address.thread);
};

/**
 * A `<device>/<thread>` address always goes to the device. A bare name goes to a local thread
 * when one matches, and only otherwise to a device thread this machine created.
 */
export const routeOf = async (
  settings: Settings,
  target: string,
  all_scope: boolean | undefined,
): Promise<Route | undefined> => {
  const address = parseAddress(target);
  const pointers = await loadPointers(settings.stateDir);
  if (address.device !== undefined) return onDevice(pointers, address.device, address.thread);
  try {
    await locate(settings, target, all_scope);
    return undefined;
  } catch (error) {
    if (!(error instanceof Refusal) || error.body.code !== "not_found") throw error;
    const pointer = findPointer(pointers, target);
    if (pointer === undefined) throw error;
    if (pointer.thread === undefined) throw unresolved(pointer);
    return { device: pointer.device, thread: pointer.thread, pointer };
  }
};

const seen = (settings: Settings, pointer: Pointer, state: Pointer["state"]): Promise<void> =>
  refreshPointer(settings.stateDir, pointer, { state, last_seen: now() });

// A device that answers keeps the pointer fresh; one that says the thread is gone marks it
// gone; one that does not answer, or answers what `decode` cannot read, leaves it as it was and
// says when it last answered. A call that changes the thread may have run there before such an
// answer, whether or not this machine keeps a pointer to the thread.
export const forward = async <T extends object>(
  settings: Settings,
  route: Route,
  op: string,
  params: object,
  decode: (answer: Json) => T,
): Promise<T> => {
  const { pointer } = route;
  try {
    const call = { ...params, thread: route.thread, all_scope: true };
    const answer = decode(
      op === "thread_read"
        ? await readOn(settings, route.device, call)
        : await callOn(settings, route.device, op, call),
    );
    if (pointer === undefined) return answer;
    const renamed = op === "thread_rename" && isRecord(params) ? asText(params["name"]) : undefined;
    return cached(answer, () =>
      refreshPointer(settings.stateDir, pointer, {
        state: "open",
        last_seen: now(),
        ...(renamed === undefined ? {} : { name: renamed }),
      }),
    );
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const { code } = error.body;
    const mutation = MUTATIONS.get(op);
    const refused =
      mutation !== undefined && outcomeOf(mutation, error) !== "not_delivered"
        ? deliveryUnknown(error)
        : error;
    if (pointer === undefined) throw refused;
    const body = refused.body;
    const annotated = new Refusal(body.code, body.message, {
      ...body,
      details: { ...body.details, pointer: pointer.id, last_seen: pointer.last_seen },
    });
    if (code === "device_unavailable") throw annotated;
    throw await cachedRefusal(annotated, () =>
      seen(settings, pointer, code === "not_found" || code === "closed" ? "gone" : pointer.state),
    );
  }
};

const MUTATIONS = new Map<string, Op>([
  ["thread_send", "send"],
  ["thread_interrupt", "interrupt"],
  ["thread_close", "close"],
  ["thread_rename", "rename"],
  ["thread_set_model", "set_model"],
  ["thread_set_reasoning", "set_reasoning"],
]);

/** Closes a device thread; its pointer is removed once the device confirms, or when gone. */
export const closeOnDevice = async (
  settings: Settings,
  route: Route,
  params: object,
): Promise<DeviceClosed> => {
  const { pointer } = route;
  if (pointer?.state === "gone") {
    return cached<DeviceClosed>(
      { device: route.device, thread: route.thread, closed: true, reason: "already_closed" },
      () => retirePointer(settings.stateDir, pointer),
    );
  }
  const closed = await forward(settings, route, "thread_close", params, (answer) =>
    decodeAs("closed", route.device, answer),
  );
  if (pointer !== undefined && closed.closed)
    return cached(closed, () => retirePointer(settings.stateDir, pointer));
  return closed;
};
