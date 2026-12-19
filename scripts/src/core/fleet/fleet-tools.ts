import { isToolsPointer, loadPointers, type ToolsPointer } from "../../device/pointers.ts";
import { printedName, readSources, type Sources } from "../../device/machines.ts";
import { LOCAL } from "../../device/reach.ts";
import { toolsStates, type ToolsState } from "../../device/tools-list.ts";
import type { Settings } from "../env-secrets/env.ts";
import { since, type FleetNode } from "./fleet.ts";
import { deviceKey, nodeId, type Origin } from "../thread-store/origin.ts";

// A thread kept by the caller's thread tools has no record here, only its pointer. Its row says
// what the pointer and a listing know (the tools' when the client has them, else the account
// relay's), and null for the rest.

// A UUIDv7 starts with its creation time in milliseconds, so a pointer's id dates it.
const createdOf = (id: string): string => {
  const ms = Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16);
  return new Date(Number.isFinite(ms) ? ms : 0).toISOString();
};

// Without an answer from the tools or the relay nothing says whether the thread runs; an open
// pointer is not an idle thread. A listing that answers without the thread means it is closed.
const statusOf = (pointer: ToolsPointer, live: ToolsState | undefined, asked: boolean) => {
  if (pointer.state === "gone") return "archived";
  if (!asked) return "unknown";
  return live?.status ?? "archived";
};

const toolsNode = (
  pointer: ToolsPointer,
  here: string,
  now: number,
  states: ReadonlyMap<string, ToolsState> | undefined,
  sources: Sources | undefined,
): FleetNode => {
  // The node id names the machine so that it resolves back to that machine alone (machines.ts).
  const machine =
    pointer.receiver ??
    (pointer.device === LOCAL
      ? here
      : sources === undefined
        ? deviceKey(pointer.device)
        : printedName(sources, pointer.device));
  const thread = pointer.thread ?? pointer.id;
  const id = nodeId(machine, thread);
  const created_at = pointer.created_at ?? createdOf(pointer.id);
  const origin: Origin = pointer.origin ?? {
    by: { kind: "legacy", id, machine },
    root: id,
    ancestors: [],
    truncated: false,
    via: "tools",
    recorded_at: created_at,
  };
  const live = states?.get(pointer.id);
  return {
    id,
    machine,
    thread,
    name: pointer.name,
    harness: pointer.harness,
    model: live?.model ?? pointer.model ?? null,
    cwd: pointer.cwd ?? null,
    workspace: "",
    status: statusOf(pointer, live, states !== undefined),
    freshness: states === undefined ? "cached" : "live",
    created_at,
    age_s: since(created_at, now),
    updated_at: pointer.last_seen ?? created_at,
    turns: null,
    queued: null,
    cost_usd: null,
    tokens: null,
    watched: null,
    origin,
    ancestors: origin.ancestors,
    truncated: origin.truncated,
    root: origin.root,
    children: [],
    transport: "tools",
    ...(pointer.alias === undefined ? {} : { alias: pointer.alias }),
    ...(origin.parent === undefined ? {} : { parent: origin.parent }),
  };
};

/** The thread-tools threads of this state folder, refreshed through the tools when there are some. */
export const toolsNodes = async (
  settings: Settings,
  here: string,
  now: number,
  signal?: AbortSignal,
): Promise<FleetNode[]> => {
  const pointers = (await loadPointers(settings.stateDir)).filter(isToolsPointer);
  const states = await toolsStates(settings, pointers, signal);
  const remote = pointers.some(
    (pointer) => pointer.receiver === undefined && pointer.device !== LOCAL,
  );
  const sources = remote ? await readSources(settings, signal) : undefined;
  return pointers.map((pointer) => toolsNode(pointer, here, now, states, sources));
};
