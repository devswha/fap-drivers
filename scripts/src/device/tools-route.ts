import type { Settings } from "../core/env.ts";
import { Refusal } from "../core/result.ts";
import { locate, parseAddress } from "../core/target.ts";
import { deliveryUnknown, outcomeOf, type Op } from "./omo-outcome.ts";
import { findPointer, isToolsPointer, loadPointers, pointerAt } from "./pointers.ts";
import type { ToolsRoute } from "./tools-calls.ts";

const isLocal = async (
  settings: Settings,
  target: string,
  all_scope: boolean | undefined,
): Promise<boolean> => {
  try {
    await locate(settings, target, all_scope);
    return true;
  } catch (error) {
    if (error instanceof Refusal && error.body.code === "not_found") return false;
    throw error;
  }
};

/**
 * The omo thread `target` names, when the caller's thread tools created it. A `<device>/<thread>`
 * address, a pointer id and a thread id name it outright; a name or an alias names it only when
 * no local thread has that name, as for any device thread.
 */
export const toolsRouteOf = async (
  settings: Settings,
  target: string,
  all_scope?: boolean,
): Promise<ToolsRoute | undefined> => {
  const pointers = (await loadPointers(settings.stateDir)).filter(isToolsPointer);
  if (pointers.length === 0) return undefined;
  const address = parseAddress(target);
  const found =
    address.device === undefined
      ? findPointer(pointers, address.thread)
      : pointerAt(pointers, address.device, address.thread);
  if (found === undefined || !isToolsPointer(found)) return undefined;
  const outright = address.device !== undefined || found.id === target || found.thread === target;
  if (!outright && (await isLocal(settings, target, all_scope))) return undefined;
  if (found.thread === undefined) {
    throw new Refusal("device_unavailable", `The create of "${found.name}" never answered.`, {
      next_action: `Repeat thread_create with idempotency_key "${found.idempotency_key}".`,
      details: { device: found.device, pointer: found.id, last_seen: found.last_seen },
    });
  }
  return { kind: "omo-threads", device: found.device, thread: found.thread, pointer: found };
};

/** A call that changes an omo thread, whose answer was lost, says its delivery is unknown. */
export const unlessLost = async <T>(op: Op, run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    if (outcomeOf(op, error) === "unknown") throw deliveryUnknown(error);
    throw error;
  }
};

/** An omo thread of the thread tools has no event stream here; its caller watches the thread. */
export const refuseEvents = (route: ToolsRoute): never => {
  throw new Refusal("unsupported", "An omo thread of the thread tools has no event stream here.", {
    next_action: `Call tool.monitor({ type: "rpc", target: "${route.thread}" }), or thread_read with wait_ms.`,
    details: { harness: "omo", reason: "events_unsupported", thread: route.thread },
  });
};
