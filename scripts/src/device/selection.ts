import { unresolved } from "./pointer-claims.ts";
import { createMachine } from "./create-machine.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { loadRecords } from "../core/thread-store/store.ts";
import { findId, findThread, parseAddress, requireWholeId } from "../core/thread-store/target.ts";
import { Refusal } from "../core/primitives/result.ts";
import { findPointer, isToolsPointer, loadPointers, pointerAt } from "./pointers.ts";
import { reachOf, relayAddressOf, relayTarget, resolveMachine } from "./machines.ts";
import { LOCAL } from "./reach.ts";
import type { Route } from "./route.ts";
import type { ToolsRoute } from "./tools-calls.ts";

export type Selected = Route | ToolsRoute | { readonly local: string };
export const selectThread = async (
  settings: Settings,
  name: string,
  target: string,
  all_scope?: boolean,
  bound = name !== LOCAL,
): Promise<Selected> => {
  const { device, thread } = parseAddress(target);
  const exact = device !== undefined;
  const place = await createMachine(settings, device ?? name);
  const { machine } = place;
  const here = machine.kind === "here";
  const records = await loadRecords(settings.stateDir);
  const eligible = here
    ? records
    : records.filter(
        (row) =>
          (row.device !== undefined && place.owns(row.device)) ||
          (!machine.relayRead && row.device_name !== undefined && place.owns(row.device_name)),
      );
  let miss: Refusal;
  try {
    const row = (exact ? findId : findThread)(eligible, thread, {
      workspace: settings.workspace,
      all: all_scope === true,
    });
    return { local: !exact && here ? thread : `local/${row.thread}` };
  } catch (error) {
    if (!(error instanceof Refusal) || error.body.code !== "not_found") throw error;
    miss = error;
  }
  const pointers = await loadPointers(settings.stateDir);
  const owned =
    exact || bound
      ? pointers.filter(
          (p) => place.owns(p.receiver ?? p.device) || (!machine.relayRead && place.owns(p.device)),
        )
      : pointers;
  const pointer = exact ? pointerAt(owned, thread) : findPointer(owned, thread);
  if (pointer !== undefined) {
    if (pointer.thread === undefined) throw unresolved(pointer);
    const owner = exact || bound ? machine : await resolveMachine(settings, pointer.device);
    if (isToolsPointer(pointer))
      return {
        kind: "omo-threads",
        device: pointer.receiver ?? (owner.relay.length ? relayTarget(owner) : pointer.device),
        thread: requireWholeId(pointer.thread),
        byId: true,
        pointer,
      };
    return {
      device: (exact || bound ? place.reachFor(pointer.device) : undefined) ?? reachOf(owner),
      thread: pointer.thread,
      pointer,
      byId: true,
    };
  }
  if (here || machine.reach === undefined) {
    if (!bound && !exact && here) throw miss;
    if (here && !settings.tools && !machine.relay.length) throw miss;
    const address = await relayAddressOf(settings, machine, thread);
    return {
      kind: "omo-threads",
      device: address.slice(0, address.indexOf("/")),
      thread,
      byId: exact,
    };
  }
  return {
    device: reachOf(machine),
    thread,
    byId: exact,
    ...(machine.relay.length === 1 && { relay: relayTarget(machine) }),
  };
};
