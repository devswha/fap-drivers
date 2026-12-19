import type { Settings } from "../core/env-secrets/env.ts";
import { deviceKey, LABEL_HOST } from "../core/thread-store/origin.ts";
import { Refusal } from "../core/primitives/result.ts";
import { confirmed } from "./machine-probe.ts";
import { isDeviceName } from "../core/thread-store/target.ts";
import { LOCAL, transportOf } from "./reach.ts";
import {
  joinRelay,
  ordered,
  ownNames,
  plainOf,
  rosterDrafts,
  shortsOf,
  type Draft,
  type RelayRow,
  type SelfNames,
} from "./machine-drafts.ts";
import { relayRoster, type Relay } from "./relay-roster.ts";
import { reachRoster, type RosterRow } from "./roster.ts";

// One rule says which machine a name names, applied once where a call names its machine (the PR
// body's design note); the Machine it returns is carried to every step after. The machines are
// this one (its names, its roster rows, its own relay devices), the reach roster's (a row's name
// is its machine; its host is an alias only while no other row carries it) and the account relay's: a relay device joins the machine one of
// whose whole names is its own; else a relay label's host joins, by its short form, the one
// roster machine whose host has that short form and no relay device yet; else it is a machine of
// its own. A name matches a machine whole (a machine id: ignoring case, a relay label's host, no
// `.local`); this machine's own name is this machine; a relay device id names that device alone,
// reached only through the relay. A name without a dot is also the alias of a host name it
// starts, taken only when a roster was read and exactly one machine has it. Two matches are
// refused; no match is a machine of exactly that name, which the reach then knows or not.

export type Machine = {
  readonly kind: "here" | "device";
  /** Its stable id: its relay device's id when it has one, else `here`, `row:<id>`. */
  readonly id: string;
  /** How it is shown: its roster row's name, else the name exactly as it was given. */
  readonly name: string;
  /** The name the reach takes for it; unset for a machine reached through the relay alone. */
  readonly reach?: string;
  /** Every machine id and relay device id it goes by; a pointer's device names it by one. */
  readonly names: ReadonlySet<string>;
  /** Its relay devices' ids, an online one first; empty when it has none or none were read. */
  readonly relay: readonly string[];
  readonly relayOnline: boolean;
  /** Whether the relay's list was read when it was resolved. */
  readonly relayRead: boolean;
  /** A host the reach reaches under the exact name of a relay device: asked what it is first. */
  readonly unverified?: true;
};

/** What a name is resolved against; a list that could not be read (or ssh's, none) is a reason. */
export type Sources = {
  readonly self: SelfNames;
  readonly reach: readonly RosterRow[] | string;
  readonly relay: Relay | string;
  /** False when this machine has no reach at all (neither hc nor ssh): no name is reached. */
  readonly transport?: boolean;
};

export const ambiguous = (name: string, found: readonly string[], why: string): Refusal =>
  new Refusal("ambiguous_target", `"${name}" ${why}.`, {
    next_action: "Pass the machine's whole name, or its relay device id, as devices() lists them.",
    details: { reason: "device_ambiguous", candidates: found },
  });

const draftName = (draft: Draft): string =>
  draft.kind === "here" ? LOCAL : (draft.row ?? draft.key);

const machineOf = (draft: Draft, given: string, sources: Sources): Machine => {
  const relayRead = typeof sources.relay === "object";
  const relay = ordered(draft.rows);
  // With no roster row the reach is asked under the name as given, when a shell line can carry it
  // and there is a reach to ask; a machine the relay lists is then reached through the relay.
  // A name the relay lists is reached through the relay unless the reach could know it too and
  // no roster says otherwise (ssh keeps none); one it does not list is asked of the reach.
  const rosterSilent = typeof sources.reach === "string" && sources.transport !== false;
  const asGiven = isDeviceName(given) && (draft.rows.length === 0 || rosterSilent);
  const reach = draft.row ?? (asGiven ? given : undefined);
  // This machine is never asked what it is: its own names are its own.
  const unverified =
    draft.kind === "device" && draft.row === undefined && asGiven && draft.rows.length > 0;
  return {
    kind: draft.kind,
    id: draft.kind === "here" ? "here" : (relay[0] ?? draft.key),
    name: draft.kind === "here" ? LOCAL : (draft.row ?? given),
    ...(draft.kind === "here" || reach === undefined ? {} : { reach }),
    names: draft.names,
    relay,
    relayOnline: draft.rows.some((row) => row.online),
    relayRead,
    ...(unverified ? { unverified: true } : {}),
  };
};

// A relay device named by its id is that device alone, reached only through the relay; it keeps
// the names of the machine it belongs to, so that machine's pointers and records are its own.
const byRelayId = (row: RelayRow, given: string, owner: Draft | undefined): Machine => {
  const others = new Set(
    (owner?.rows ?? []).filter((each) => each !== row).map((each) => each.id.toLowerCase()),
  );
  const names = [...(owner?.names ?? [])].filter((name) => !others.has(name));
  return {
    kind: "device",
    id: row.id,
    name: given,
    names: new Set([...names, row.id.toLowerCase()]),
    relay: [row.id],
    relayOnline: row.online,
    relayRead: true,
  };
};

/** The machine `name` names among `sources` (pure: `resolveMachine` over lists already read). */
export const machineIn = (sources: Sources, name: string, aliases = true): Machine => {
  const here: Draft = {
    kind: "here",
    key: "here",
    names: new Set(sources.self.names),
    hosts: new Set(sources.self.hosts),
    rows: [],
    cuts: new Set(sources.self.cuts),
  };
  const drafts = [
    here,
    ...rosterDrafts(typeof sources.reach === "string" ? [] : sources.reach, here),
  ];
  // Every spelling of one whole name (case, `.local`) is that name, from here on.
  const spelled = plainOf(name);
  // The machine id this machine prints in its node ids, written so, is this machine: every address
  // it prints routes back to it, whatever another device is called.
  const printed = sources.self.printed !== undefined && spelled === sources.self.printed;
  if (typeof sources.relay === "object") joinRelay(drafts, here, sources.relay);
  if (typeof sources.relay === "object" && !printed) {
    const row = sources.relay.rows.find((each) => each.id.toLowerCase() === name.toLowerCase());
    if (row !== undefined && !row.self) {
      return byRelayId(
        row,
        name,
        drafts.find((draft) => draft.rows.includes(row)),
      );
    }
    // A name two relay devices carry, whole, is refused before anything else: nothing tells them
    // apart, a roster row of that name included.
    const otherDevices = sources.relay.rows.filter((each) => !each.self);
    const named = otherDevices.filter((each) => plainOf(each.name) === spelled);
    const same = named.length
      ? named
      : otherDevices.filter(
          (each) => LABEL_HOST.test(each.name) && deviceKey(each.name) === spelled,
        );
    if (same.length > 1) {
      throw ambiguous(
        name,
        same.map((each) => each.id),
        "names more than one relay device",
      );
    }
    // A relay device's own name, whole, before any name read out of a label.
    const exact = new Set(
      sources.relay.rows
        .filter((each) => plainOf(each.name) === spelled)
        .flatMap((each) => drafts.filter((draft) => draft.rows.includes(each))),
    );
    if (exact.size > 1)
      throw ambiguous(name, [...exact].map(draftName), "names more than one machine");
    const [owner] = exact;
    if (owner !== undefined)
      return machineOf(owner.kind === "device" ? { ...owner, rows: named } : owner, name, sources);
  }
  if (name === LOCAL) return machineOf(here, name, sources);
  const id = isDeviceName(spelled) || LABEL_HOST.test(name) ? deviceKey(name) : spelled;
  const whole = drafts.filter((draft) => draft.names.has(id));
  if (whole.includes(here)) return machineOf(here, name, sources);
  if (whole.length > 1) throw ambiguous(name, whole.map(draftName), "names more than one machine");
  if (whole[0] !== undefined) return machineOf(whole[0], name, sources);
  const carrying = drafts.filter(
    (draft) =>
      draft.shared !== undefined &&
      (draft.shared.has(id) || (aliases && !id.includes(".") && shortsOf(draft.shared).has(id))),
  );
  if (carrying.length > 1)
    throw ambiguous(
      name,
      carrying.map(draftName),
      "is a host more than one roster machine carries",
    );
  if (carrying[0] !== undefined) return machineOf(carrying[0], name, sources);
  // An id a skill from before sisyphuslabs/omo-harness-skill#87 cut a long machine name to (core/thread-store/origin.ts cutKey), which the
  // addresses that machine printed then carry, still names it: after its whole names and hosts,
  // before a short name is read as an alias.
  const cut = drafts.filter((draft) => draft.cuts?.has(id) === true);
  if (cut.includes(here)) return machineOf(here, name, sources);
  if (cut.length > 1) throw ambiguous(name, cut.map(draftName), "names more than one machine");
  if (cut[0] !== undefined) return machineOf(cut[0], name, sources);
  const alias =
    !aliases || id.includes(".") ? [] : drafts.filter((draft) => shortsOf(draft.hosts).has(id));
  if (alias.length > 0 && typeof sources.reach === "string") {
    throw ambiguous(
      name,
      alias.map(draftName),
      "is a short name only a roster, which there is none of, could tell",
    );
  }
  if (alias.length > 1)
    throw ambiguous(name, alias.map(draftName), "is the short name of more than one machine");
  if (alias[0] !== undefined) return machineOf(alias[0], name, sources);
  return machineOf(
    { kind: "device", key: `name:${id}`, names: new Set([id]), hosts: new Set(), rows: [] },
    name,
    sources,
  );
};

const hasTransport = (settings: Settings): boolean => {
  try {
    transportOf(settings);
    return true;
  } catch (error) {
    if (error instanceof Refusal) return false;
    throw error;
  }
};

// The reach's roster, or why there is none to tell names apart by: ssh has no roster, and a
// machine with no reach at all cannot list one.
const rosterOf = async (
  settings: Settings,
  signal?: AbortSignal,
): Promise<readonly RosterRow[] | string> => {
  try {
    if (transportOf(settings) === "ssh") return "the ssh reach keeps no roster";
    return await reachRoster(settings, signal);
  } catch (error) {
    if (error instanceof Refusal) return error.message;
    throw error;
  }
};

/**
 * The machine `name` names, as the reach roster and the relay's list read now. This is the one
 * resolution of a call: what it returns is carried to every step after it.
 */
export const resolveMachine = async (
  settings: Settings,
  name: string,
  signal?: AbortSignal,
): Promise<Machine> => {
  if (name === LOCAL)
    return machineIn({ self: ownNames(settings), reach: [], relay: "not read" }, LOCAL);
  // Every other name, this machine's own included, is resolved against both lists: a relay device
  // whose exact name it is may be another machine.
  return settled(settings, await readSources(settings, signal), name, signal);
};

/**
 * The machine `name` names among lists already read, once a host the reach reaches under a relay
 * device's name has said what it is (machine-probe.ts).
 */
export const settled = async (
  settings: Settings,
  sources: Sources,
  name: string,
  signal?: AbortSignal,
): Promise<Machine> => {
  const machine = machineIn(sources, name);
  return machine.unverified === true ? confirmed(settings, name, machine, signal) : machine;
};

/** The lists names are resolved against, as they read now. */
export const readSources = async (settings: Settings, signal?: AbortSignal): Promise<Sources> => {
  const [reach, relay] = await Promise.all([
    rosterOf(settings, signal),
    relayRoster(settings, signal),
  ]);
  return { self: ownNames(settings), reach, relay, transport: hasTransport(settings) };
};

const tried = (sources: Sources, name: string): Machine | undefined => {
  try {
    return machineIn(sources, name);
  } catch (error) {
    if (error instanceof Refusal) return undefined;
    throw error;
  }
};

/**
 * How a machine kept as `device` is printed in an address: its machine id when that resolves back
 * to it, else the name as written, else its relay device id, so that what is printed resolves to
 * that machine alone from any caller (another machine may share its short form).
 */
export const printedName = (sources: Sources, device: string): string => {
  const own = tried(sources, device);
  if (own === undefined) return device;
  const same = (name: string): boolean => {
    const found = tried(sources, name);
    return found !== undefined && found.kind === own.kind && found.id === own.id;
  };
  // A relay device id is the one name no other machine prints: it goes first when there is one.
  const relayId = own.relay.length === 1 ? own.relay : [];
  return [...relayId, deviceKey(device), device].find(same) ?? device;
};

export { reachOf, relayAddressOf, relayTarget } from "./machine-target.ts";
