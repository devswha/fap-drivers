import { isThreadId } from "../core/primitives/ids.ts";
import { toolsOwner } from "./tools-owner.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { asText, isRecord, now, type Json } from "../core/disk/files.ts";
import type { ListParams } from "../core/calls/manage.ts";
import { Refusal } from "../core/primitives/result.ts";
import type { ThreadStatus } from "../core/views/views.ts";
import { refreshPointer, type ToolsPointer } from "./pointers.ts";
import type { DeviceRow } from "./threads.ts";
import { relayThreads } from "./relay-roster.ts";
import { invokeTool, listedStatus, modelFromTool, statusFromTool } from "./tools-port.ts";

const matchToolRow = (rows: readonly Json[], pointer: ToolsPointer): Json | undefined =>
  rows.find((row) => {
    const id = asText(row["thread"]);
    const device = asText(row["device"]);
    if (pointer.receiver && device && device !== pointer.receiver) return false;
    return (
      id === pointer.thread || id === `${pointer.receiver ?? pointer.device}/${pointer.thread}`
    );
  });

// How long a client without thread tools waits for the relay's thread list.
const RELAY_LIST_MS = 20_000;

// The threads the caller's thread tools list; undefined without tools or when they do not answer.
const readToolList = async (
  settings: Settings,
  all_scope: boolean,
): Promise<readonly Json[] | undefined> => {
  if (settings.tools === undefined) return undefined;
  try {
    const answer = await invokeTool(settings.tools, "thread_list", {
      all_scope,
      state: ["running", "idle", "inactive", "archived"],
    });
    const raw = answer["threads"];
    return Array.isArray(raw) ? raw.filter(isRecord) : undefined;
  } catch (error) {
    if (error instanceof Refusal && error.body.code === "device_unavailable") return undefined;
    throw error;
  }
};

// What the fleet view reads: the tools' list, or without tools the account relay's (`omo thread
// list`, as the `omo` harness reads it); undefined when neither answers. Only the fleet view reads
// the relay, and it writes no pointer from what it reads.
const readFleetList = async (
  settings: Settings,
  signal?: AbortSignal,
): Promise<readonly Json[] | undefined> => {
  if (settings.tools !== undefined) return readToolList(settings, true);
  const listed = await relayThreads(settings, signal ?? AbortSignal.timeout(RELAY_LIST_MS));
  return typeof listed === "string" ? undefined : listed;
};

/** What the thread tools say of one of their threads now; empty when they no longer list it. */
export type ToolsState = {
  readonly status?: ThreadStatus | "inactive";
  readonly model?: string;
};

/** Each tools pointer's live state by pointer id, or undefined when neither tools nor relay answer. */
export const toolsStates = async (
  settings: Settings,
  pointers: readonly ToolsPointer[],
  signal?: AbortSignal,
): Promise<Map<string, ToolsState> | undefined> => {
  if (pointers.length === 0) return new Map();
  const listed = await readFleetList(settings, signal);
  if (listed === undefined) return undefined;
  return new Map(
    pointers.map((pointer) => {
      const found = matchToolRow(listed, pointer);
      const status = found === undefined ? undefined : listedStatus(found);
      const model = modelFromTool(found?.["model"]);
      return [
        pointer.id,
        { ...(status === undefined ? {} : { status }), ...(model === undefined ? {} : { model }) },
      ];
    }),
  );
};

// The stable receiver the pointer recorded, or the one the tools' row proves; a pointer written
// before receivers were recorded keeps its stored placement when nothing proves one.
const receiverOf = async (
  settings: Settings,
  pointer: ToolsPointer,
  found: Json | undefined,
): Promise<string | undefined> => {
  if (pointer.receiver !== undefined || found === undefined) return pointer.receiver;
  try {
    return await toolsOwner(settings, pointer.device, asText(found["device"]));
  } catch (error) {
    if (error instanceof Refusal && error.body.details?.["reason"] === "device_unresolved")
      return undefined;
    throw error;
  }
};

/** Refreshes `omo-threads` pointers through `tools.thread_list`, or marks them stale without tools. */
export const listToolsRows = async (
  settings: Settings,
  pointers: readonly ToolsPointer[],
  params: ListParams,
): Promise<DeviceRow[]> => {
  if (pointers.length === 0) return [];
  const listed = await readToolList(settings, params.all_scope === true);
  const wanted: readonly ThreadStatus[] = params.state ?? ["running", "idle"];
  const rows: DeviceRow[] = [];
  for (const pointer of pointers) {
    const found = listed === undefined ? undefined : matchToolRow(listed, pointer);
    if (params.all_scope !== true && listed !== undefined && pointer.thread !== undefined && !found)
      continue;
    const state =
      listed !== undefined && pointer.state === "open" && found === undefined
        ? "gone"
        : pointer.state;
    const receiver = await receiverOf(settings, pointer, found);
    const seen = { state, last_seen: now(), ...(receiver && { receiver }) };
    const fresh: ToolsPointer = listed === undefined ? pointer : { ...pointer, ...seen };
    // Only what this list saw is written, onto the record as it is now (a rename since stays).
    if (fresh !== pointer) await refreshPointer(settings.stateDir, pointer, seen);
    const status = found === undefined ? undefined : statusFromTool(found);
    const shown =
      status === undefined
        ? fresh.state !== "gone" || wanted.includes("archived")
        : wanted.includes(status);
    if (!shown) continue;
    const device = receiver ?? pointer.device;
    const whole = fresh.thread !== undefined && isThreadId(fresh.thread);
    const row: DeviceRow = {
      thread: whole ? `${device}/${fresh.thread}` : fresh.id,
      ...(fresh.thread !== undefined && !whole && { reason: "not_a_whole_id" }),
      pointer: fresh.id,
      device,
      name: fresh.name,
      harness: fresh.harness,
      state: fresh.state,
      last_seen: fresh.last_seen,
      ...(fresh.alias === undefined ? {} : { alias: fresh.alias }),
      ...(listed === undefined ? { stale: true } : {}),
      ...(status === undefined ? {} : { status }),
    };
    rows.push(row);
  }
  return rows;
};
