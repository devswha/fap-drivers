import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Settings } from "../core/env.ts";
import type { MachineSource } from "../core/fleet.ts";
import { asText, CorruptStateError, hasCode, isRecord, writeJson } from "../core/files.ts";
import { Refusal } from "../core/result.ts";
import { isReachPointer, isToolsPointer, loadPointers } from "./pointers.ts";
import { LOCAL } from "./reach.ts";
import { deviceKey, listDevices, type Device } from "./roster.ts";

// Which machines a fleet read covers, and which of them it asks. A machine once seen stays in
// the list: the roster's rows whatever their state, the devices this machine created threads
// on, and every machine that answered before (kept in <state>/fleet/machines.json). A machine
// that cannot be asked is still a row, with the reason. One machine is one row: names are
// compared by machine id (`deviceKey`), so a case variant or a relay label never adds a row.

type Listed = { readonly machine: string; readonly sources?: readonly MachineSource[] };

export type Member =
  | (Listed & { readonly ask: true; readonly state?: string })
  | (Listed & {
      readonly ask: false;
      readonly freshness: "unreachable" | "cached";
      readonly error: string;
    });

type Known = {
  readonly machine: string;
  readonly last_ok_at: string;
  readonly last_seen_state: string;
};

const membersFile = (stateDir: string): string => join(stateDir, "fleet", "machines.json");

// The file is a JSON array, which readJson (objects only) does not read.
const readArray = async (path: string): Promise<unknown[]> => {
  const text = await Bun.file(path)
    .text()
    .catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return "[]";
      throw error;
    });
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) return parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new CorruptStateError(path, "is not a list of machines");
};

const readKnown = async (stateDir: string): Promise<Known[]> => {
  const rows = await readArray(membersFile(stateDir));
  return rows.flatMap((row): Known[] => {
    const machine = isRecord(row) ? asText(row["machine"]) : undefined;
    if (!isRecord(row) || machine === undefined) return [];
    return [
      {
        machine,
        last_ok_at: asText(row["last_ok_at"]) ?? "",
        last_seen_state: asText(row["last_seen_state"]) ?? "",
      },
    ];
  });
};

/** Notes the machines that answered, so a later read keeps them when the roster loses them. */
export const rememberMembers = async (
  stateDir: string,
  answered: readonly { readonly machine: string; readonly state?: string }[],
  at: string,
): Promise<void> => {
  if (answered.length === 0) return;
  const known = new Map((await readKnown(stateDir)).map((row) => [row.machine, row]));
  for (const { machine, state } of answered) {
    known.set(machine, { machine, last_ok_at: at, last_seen_state: state ?? "answered" });
  }
  await mkdir(join(stateDir, "fleet"), { recursive: true });
  await writeJson(membersFile(stateDir), [...known.values()]);
};

const RELAY_STATES = ["online", "offline"];

// A relay-only device (the account relay lists it, herdr-core does not) runs `omo` threads but
// may have no reach: under ssh any host is tried, under herdr-core it is not in the roster. A
// roster machine herdr-core cannot reach whose relay device is online is the relay's `cached`
// row rather than an unreachable one: the better of what its two sources say.
const rosterMember = (device: Device, ssh: boolean): Member => {
  const { name: machine, state } = device;
  const relayOnly = device.relay.length > 0 && RELAY_STATES.includes(state);
  const sources: MachineSource[] = relayOnly
    ? ["relay"]
    : device.relay.length > 0
      ? ["roster", "relay"]
      : ["roster"];
  const listed = { machine, sources };
  const relayed = device.relay.some((row) => row.online);
  if (state === "connected" || (state === "online" && (ssh || !relayOnly))) {
    return { ...listed, ask: true, state };
  }
  if (relayed) return { ...listed, ask: false, freshness: "cached", error: "relay_only" };
  return { ...listed, ask: false, freshness: "unreachable", error: `roster:${state}` };
};

type Roster = {
  readonly devices: readonly Device[];
  readonly readable: boolean;
  readonly ssh: boolean;
};

const readRoster = async (settings: Settings, signal: AbortSignal): Promise<Roster> => {
  try {
    const listed = await listDevices(settings, signal);
    const ssh = listed.transport === "ssh";
    return {
      devices: listed.devices.filter((device) => !device.local),
      readable: listed.reach_error === undefined,
      ssh,
    };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    return { devices: [], readable: false, ssh: false };
  }
};

const named = (machines: readonly string[], here: string): Member[] =>
  [...new Set(machines)]
    .filter((name) => name !== LOCAL && name !== here)
    .map((machine) => ({ machine, ask: true }));

/** The devices one read covers (excluding this machine), in roster, pointer, then memory order. */
export const fleetMembers = async (
  settings: Settings,
  machines: "all" | "local" | readonly string[] | undefined,
  here: string,
  signal: AbortSignal,
): Promise<Member[]> => {
  if (machines === "local") return [];
  if (machines !== undefined && machines !== "all") return named(machines, here);
  const roster = await readRoster(settings, signal);
  const members = new Map<string, Member>();
  // The first source to name a machine keeps its row; a later name for it adds nothing.
  const add = (member: Member): void => {
    const key = deviceKey(member.machine);
    if (!members.has(key)) members.set(key, member);
  };
  for (const device of roster.devices) add(rosterMember(device, roster.ssh));
  const pointers = await loadPointers(settings.stateDir);
  for (const { device } of pointers.filter(isReachPointer)) add({ machine: device, ask: true });
  // A device known only through the caller's thread tools has no reach of this SDK to ask.
  for (const { device } of pointers.filter(isToolsPointer)) {
    if (device === LOCAL) continue;
    add({ machine: device, ask: false, freshness: "cached", error: "tools_only" });
  }
  const { ssh } = roster;
  for (const { machine } of await readKnown(settings.stateDir)) {
    const error = roster.readable ? "roster:absent" : "roster_unavailable";
    add(ssh ? { machine, ask: true } : { machine, ask: false, freshness: "unreachable", error });
  }
  const self = deviceKey(here);
  return [...members.values()].filter(
    (member) => member.machine !== LOCAL && deviceKey(member.machine) !== self,
  );
};
