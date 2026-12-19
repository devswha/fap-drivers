import { deviceLease } from "./caller-writers.ts";
import { withOperation } from "../core/receipts/operation.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { asText, isRecord, now, type Json } from "../core/disk/files.ts";
import { cached, cachedRefusal, Refusal } from "../core/primitives/result.ts";
import { endSelection } from "../core/process/writers.ts";
import { decodeAs, type DeviceClosed } from "./decode.ts";
import { retirePointer } from "./pointer-claims.ts";
import { loadPointers, pointerAt, refreshPointer, type Pointer } from "./pointers.ts";
import { opOf } from "../ops/index.ts";
import { deliveryUnknown, outcomeOf } from "./omo-outcome.ts";
import { answered, linkTo } from "../link/link.ts";
import { later } from "../link/last-seen.ts";

/** Where a call about a thread goes when the thread lives on another machine. */
export type Route = {
  readonly device: string;
  /** A whole ID from a qualified address or pointer, otherwise a user-entered bare selector. */
  readonly thread: string;
  readonly byId?: boolean;
  readonly allScope?: boolean;
  readonly relay?: string;
  readonly pointer?: Pointer;
};

/** The device itself answered that no thread has the ID asked for: an absence, not a lost binding. */
export const absentOnDevice = (error: unknown): boolean =>
  error instanceof Refusal &&
  error.body.code === "not_found" &&
  error.body.details?.["reason"] === "no_thread" &&
  error.body.details?.["answered_by"] === "device";

// A refusal may mean the receiver could not bind the requested identity. It can
// refresh the contact time, but cannot establish that the thread is gone.
export const forward = async <T extends object>(
  settings: Settings,
  route: Route,
  op: string,
  params: object,
  decode: (answer: Json) => T,
): Promise<T> => {
  const { pointer } = route;
  const call = () => forwardOwned(settings, route, op, params, decode);
  if (pointer !== undefined) return withOperation(settings, { pointers: [pointer.id] }, call);
  // Nothing of this machine's is written for a thread it holds no pointer for: once routed, the
  // call holds no local thread from idle while the device answers.
  endSelection(settings.stateDir);
  return call();
};
const forwardOwned = async <T extends object>(
  settings: Settings,
  route: Route,
  op: string,
  params: object,
  decode: (answer: Json) => T,
): Promise<T> => {
  const { pointer } = route;
  try {
    const call = { ...params, thread: route.thread };
    const limits = { byId: route.byId === true || pointer !== undefined };
    const raw = answered(await linkTo(settings, route.device).call(op, call, limits));
    const id = isRecord(raw["thread"]) ? raw["thread"]["thread"] : raw["thread"];
    if (limits.byId && id !== route.thread)
      throw new Refusal(
        "device_unavailable",
        "The receiver did not confirm the requested thread ID.",
      );
    const answer = decode(raw);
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
    const mutation = opOf(op)?.mutation;
    const refused =
      mutation != null && outcomeOf(mutation, error) !== "not_delivered"
        ? deliveryUnknown(error)
        : error;
    if (pointer === undefined) throw refused;
    const body = refused.body;
    // The pointer's last answer, or the link's (link/last-seen.ts), whichever is later.
    const last_seen = later(asText(body.details?.["last_seen"]), pointer.last_seen);
    const annotated = new Refusal(body.code, body.message, {
      ...body,
      details: { ...body.details, pointer: pointer.id, last_seen },
    });
    if (code === "device_unavailable") throw annotated;
    throw await cachedRefusal(annotated, () =>
      refreshPointer(settings.stateDir, pointer, { last_seen: now() }),
    );
  }
};

/** Closes a device thread; its pointer is removed once the device confirms, or says it is gone. */
export const closeOnDevice = async (
  settings: Settings,
  route: Route,
  params: object,
): Promise<DeviceClosed> => {
  return deviceLease(settings, route.device, async () => {
    const pointers = await loadPointers(settings.stateDir);
    const pointer = pointerAt(
      pointers.filter((p) => p.device === (route.pointer?.device ?? route.device)),
      route.thread,
    );
    return closeOwned(
      settings,
      pointer ? { ...route, pointer, thread: pointer.thread ?? route.thread } : route,
      params,
    );
  });
};
const closeOwned = async (
  settings: Settings,
  route: Route,
  params: object,
): Promise<DeviceClosed> => {
  const { pointer } = route;
  const close = async (): Promise<DeviceClosed> => {
    try {
      const closed = await forwardOwned(settings, route, "thread_close", params, (answer) =>
        decodeAs("closed", route.device, answer),
      );
      if (pointer !== undefined && closed.closed)
        return cached(closed, () => retirePointer(settings.stateDir, pointer));
      return closed;
    } catch (error) {
      // A pointer's close is asked by whole ID: a device without that thread has it closed already.
      if (pointer === undefined || !absentOnDevice(error)) throw error;
      const gone = { device: route.device, thread: route.thread, closed: true } as const;
      return cached<DeviceClosed>({ ...gone, reason: "already_closed" }, () =>
        retirePointer(settings.stateDir, pointer),
      );
    }
  };
  return pointer === undefined
    ? close()
    : withOperation(settings, { pointers: [pointer.id] }, close);
};
