import type { Settings } from "../core/env.ts";
import { asText, isRecord, now, type Json } from "../core/files.ts";
import type { ListParams } from "../core/manage.ts";
import { Refusal } from "../core/result.ts";
import { isDeviceName } from "../core/target.ts";
import type { ThreadStatus } from "../core/views.ts";
import { refreshPointer, type ToolsPointer } from "./pointers.ts";
import { LOCAL } from "./reach.ts";
import type { DeviceRow } from "./threads.ts";
import { relayThreads } from "./roster.ts";
import { invokeTool, listedStatus, modelFromTool, statusFromTool } from "./tools-port.ts";

const toolsRowAddress = (pointer: ToolsPointer): string => {
  if (pointer.thread === undefined) return pointer.id;
  if (pointer.device === LOCAL || !isDeviceName(pointer.device)) return pointer.thread;
  return `${pointer.device}/${pointer.thread}`;
};

const matchToolRow = (rows: readonly Json[], pointer: ToolsPointer): Json | undefined =>
  rows.find((row) => {
    const id = asText(row["thread"]);
    return id === pointer.thread || id === `${pointer.device}/${pointer.thread}`;
  });

// How long a client without thread tools waits for the relay's thread list.
const RELAY_LIST_MS = 20_000;

// The threads the caller's thread tools list; undefined without tools or when they do not answer.
const readToolList = async (settings: Settings): Promise<readonly Json[] | undefined> => {
  if (settings.tools === undefined) return undefined;
  try {
    const answer = await invokeTool(settings.tools, "thread_list", {
      all_scope: true,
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
const readFleetList = async (settings: Settings): Promise<readonly Json[] | undefined> => {
  if (settings.tools !== undefined) return readToolList(settings);
  const listed = await relayThreads(settings, AbortSignal.timeout(RELAY_LIST_MS));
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
): Promise<Map<string, ToolsState> | undefined> => {
  if (pointers.length === 0) return new Map();
  const listed = await readFleetList(settings);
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

/** Refreshes `omo-threads` pointers through `tools.thread_list`, or marks them stale without tools. */
export const listToolsRows = async (
  settings: Settings,
  pointers: readonly ToolsPointer[],
  params: ListParams,
): Promise<DeviceRow[]> => {
  if (pointers.length === 0) return [];
  const listed = await readToolList(settings);
  const wanted: readonly ThreadStatus[] = params.state ?? ["running", "idle"];
  const rows: DeviceRow[] = [];
  for (const pointer of pointers) {
    const found = listed === undefined ? undefined : matchToolRow(listed, pointer);
    const state =
      listed !== undefined && pointer.state === "open" && found === undefined
        ? "gone"
        : pointer.state;
    const seen = { state, last_seen: now() };
    const fresh: ToolsPointer = listed === undefined ? pointer : { ...pointer, ...seen };
    // Only what this list saw is written, onto the record as it is now (a rename since stays).
    if (fresh !== pointer) await refreshPointer(settings.stateDir, pointer, seen);
    const status = found === undefined ? undefined : statusFromTool(found);
    const row: DeviceRow = {
      thread: toolsRowAddress(fresh),
      pointer: fresh.id,
      device: fresh.device,
      name: fresh.name,
      harness: fresh.harness,
      state: fresh.state,
      last_seen: fresh.last_seen,
      ...(fresh.alias === undefined ? {} : { alias: fresh.alias }),
      ...(listed === undefined ? { stale: true } : {}),
      ...(status === undefined ? {} : { status }),
    };
    const shown =
      row.status === undefined
        ? row.state !== "gone" || wanted.includes("archived")
        : wanted.includes(row.status);
    if (shown) rows.push(row);
  }
  return rows;
};
