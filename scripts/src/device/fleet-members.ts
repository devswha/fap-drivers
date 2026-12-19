import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Settings } from "../core/env.ts";
import type { MachineSource } from "../core/fleet.ts";
import { asText, CorruptStateError, hasCode, isRecord, writeJson } from "../core/files.ts";
import { Refusal } from "../core/result.ts";
import { isReachPointer, isToolsPointer, loadPointers } from "./pointers.ts";
import { LOCAL, transportOf } from "./reach.ts";
import { confirmed } from "./machine-probe.ts";
import { machineIn, type Machine, type Sources } from "./machines.ts";
import { deviceKey } from "../core/origin.ts";
import { devicesFrom, type Device } from "./roster.ts";

// Which machines a fleet read covers, and which of them it asks. A machine once seen stays in
// the list: the roster's rows whatever their state, the devices this machine created threads
// on, and every machine that answered before (kept in <state>/fleet/machines.json). A machine
// that cannot be asked is still a row, with the reason. One machine is one row: names are
// compared as machines (machines.ts), so a case variant or a relay label never adds a row, and
// two machines of one short name (`build-box`, `build-box.staging`) stay two.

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

const readRoster = (settings: Settings, known: Sources): Roster => {
  try {
    const listed = devicesFrom(transportOf(settings), known.reach, known.relay);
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

// What one name is among the fleet's machines (machines.ts): this machine, a machine asked under
// the name the reach takes for it, or a row that cannot be asked, with the reason. A host named
// as a relay device that did not say it is that device (it names other relay devices as its own,
// or any refusal kept it from saying: no answer, a route this caller may not take, a skill that
// cannot say) is listed under the device's relay id, asked of no reach, so no other machine's
// threads are listed under that name and one host does not fail the read.
const memberOf = async (
  settings: Settings,
  known: Sources,
  name: string,
  signal: AbortSignal,
): Promise<{ readonly id: string; readonly member: Member }> => {
  const ambiguous = (): { readonly id: string; readonly member: Member } => ({
    id: `name:${deviceKey(name)}`,
    member: { machine: name, ask: false, freshness: "unreachable", error: "device_ambiguous" },
  });
  let found: Machine;
  try {
    found = machineIn(known, name);
  } catch (error) {
    if (error instanceof Refusal && error.body.code === "ambiguous_target") return ambiguous();
    throw error;
  }
  let machine = found;
  if (found.unverified === true) {
    try {
      machine = await confirmed(settings, name, found, signal);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const [id] = found.relay;
      if (id === undefined || found.relay.length > 1) return ambiguous();
      return { id, member: { machine: id, ask: false, freshness: "cached", error: "relay_only" } };
    }
  }
  if (machine.kind === "here") return { id: "here", member: { machine: LOCAL, ask: true } };
  if (machine.reach !== undefined) {
    return { id: machine.id, member: { machine: machine.reach, ask: true } };
  }
  return {
    id: machine.id,
    member: { machine: name, ask: false, freshness: "cached", error: "relay_only" },
  };
};

/** The devices one read covers (excluding this machine), in roster, pointer, then memory order. */
export const fleetMembers = async (
  settings: Settings,
  machines: "all" | "local" | readonly string[] | undefined,
  here: string,
  signal: AbortSignal,
  known: Sources,
): Promise<Member[]> => {
  if (machines === "local") return [];
  // One resolution over both lists, the one a device client's is (machines.ts).
  const members = new Map<string, Member>();
  // The first source to name a machine keeps its row; a later name for it adds nothing.
  const add = async (name: string, member?: Member): Promise<void> => {
    const found = await memberOf(settings, known, name, signal);
    if (found.id === "here" || members.has(found.id)) return;
    // A row its source could not ask stays so; one it could is asked as the resolution says. Its
    // name is always the resolution's (a host not shown to be a relay device shows its relay id).
    const chosen =
      member === undefined || (member.ask && !found.member.ask) ? found.member : member;
    const asked = { ...chosen, machine: found.member.machine };
    members.set(found.id, asked);
  };
  if (machines !== undefined && machines !== "all") {
    for (const name of machines) if (name !== LOCAL && name !== here) await add(name);
    return [...members.values()];
  }
  const roster = readRoster(settings, known);
  for (const device of roster.devices) await add(device.name, rosterMember(device, roster.ssh));
  const pointers = await loadPointers(settings.stateDir);
  for (const { device } of pointers.filter(isReachPointer)) await add(device);
  // A device known only through the caller's thread tools has no reach of this SDK to ask.
  for (const { device } of pointers.filter(isToolsPointer)) {
    if (device === LOCAL) continue;
    await add(device, { machine: device, ask: false, freshness: "cached", error: "tools_only" });
  }
  const { ssh } = roster;
  for (const { machine } of await readKnown(settings.stateDir)) {
    const error = roster.readable ? "roster:absent" : "roster_unavailable";
    await add(
      machine,
      ssh ? { machine, ask: true } : { machine, ask: false, freshness: "unreachable", error },
    );
  }
  return [...members.values()];
};
