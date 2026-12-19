import { join } from "node:path";
import type { Settings } from "../core/env.ts";
import { hostId } from "../core/host-id.ts";
import { assemble } from "../core/fleet-tree.ts";
import { scanLocal, type FleetMachine, type FleetNode, type FleetSnapshot } from "../core/fleet.ts";
import type { Alias } from "../core/lineage.ts";
import { machineId } from "../core/origin.ts";
import { Refusal } from "../core/result.ts";
import { checkReachName } from "../core/target.ts";
import { machineIn, readSources, type Sources } from "./machines.ts";
import { decodeLocal } from "./fleet-decode.ts";
import { fleetMembers, rememberMembers, type Member } from "./fleet-members.ts";
import { capture, LOCAL } from "./reach.ts";
import { answered as linkAnswer, linkTo } from "../link/link.ts";

export type FleetLocalParams = { readonly include_archived?: boolean };

export type FleetParams = {
  /** Default `all`: this machine, every connected device of the roster and every device it created threads on. */
  readonly machines?: "all" | "local" | readonly string[];
  readonly include_archived?: boolean;
  /** How long one device may take to answer before it is reported unreachable. Default 20 s. */
  readonly timeout_ms?: number;
  readonly now?: () => number;
  /** The deadline of one read of `machine` (`roster` for the roster); a test injects its own. */
  readonly timer?: Timer;
};

export type Timer = (machine: string, ms: number) => AbortSignal;

const systemTimer: Timer = (_machine, ms) => AbortSignal.timeout(ms);

/** One machine's own rows, as `fleet_local` answers them. */
export type FleetLocal = {
  readonly machine: string;
  /** The machine's stored host id; a reader that does not know it ignores it. */
  readonly host_id?: string;
  readonly as_of: string;
  readonly nodes: readonly FleetNode[];
  readonly skill_head?: string;
  /** What could not be read; the rows that could are still here. */
  readonly error?: string;
  /** The sessions and ids threads of this machine ran under, by that id (`references/fleet.md`). */
  readonly aliases: Readonly<Record<string, Alias>>;
};

const FLEET_TIMEOUT_MS = 20_000;
const SKILL_ROOT = join(import.meta.dir, "..", "..", "..");

/** The skill's short commit on this machine, when git can read it. */
export const skillHead = async (settings: Settings): Promise<string | undefined> => {
  try {
    const head = await capture(settings, ["git", "-C", SKILL_ROOT, "rev-parse", "--short", "HEAD"]);
    return head.exit_code === 0 ? head.stdout.trim() : undefined;
  } catch (error) {
    if (error instanceof Refusal) return undefined;
    throw error;
  }
};

/** This machine's threads as fleet rows, with the skill revision it runs. */
export const fleetLocal = async (
  settings: Settings,
  params: FleetLocalParams & { readonly now?: () => number; readonly signal?: AbortSignal },
): Promise<FleetLocal> => {
  const now = params.now ?? Date.now;
  const [scan, skill_head, host_id] = await Promise.all([
    scanLocal(settings, params),
    skillHead(settings),
    hostId(settings),
  ]);
  return {
    machine: machineId(settings.env),
    host_id,
    as_of: new Date(now()).toISOString(),
    nodes: scan.nodes,
    aliases: scan.aliases,
    ...(skill_head === undefined ? {} : { skill_head }),
    ...(scan.errors.length === 0 ? {} : { error: scan.errors.join("; ") }),
  };
};

const timedOut = (device: string, timeout_ms: number): Refusal =>
  new Refusal("device_unavailable", `${device} did not answer within ${timeout_ms} ms.`, {
    details: { device, reason: "timeout" },
  });

// This machine's rows under the deadline every machine has: a read that outlives it is cut off.
const fleetHere = async (
  settings: Settings,
  params: FleetLocalParams & { readonly now: () => number },
  timeout_ms: number,
  stop: AbortSignal | undefined,
  timer: Timer,
): Promise<FleetLocal> => {
  const here = machineId(settings.env);
  const timeout = timer(here, timeout_ms);
  const signal = stop === undefined ? timeout : AbortSignal.any([timeout, stop]);
  const cut = new Promise<never>((_, reject) => {
    const abort = () =>
      reject(
        timeout.aborted
          ? timedOut(here, timeout_ms)
          : new Refusal("device_unavailable", `${here} was not read: the fleet read stopped.`),
      );
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
  return Promise.race([fleetLocal(settings, { ...params, signal }), cut]);
};

/** One device's rows through the reach, cut off after `timeout_ms` or when `signal` aborts. */
export const fleetOn = async (
  settings: Settings,
  device: string,
  params: FleetLocalParams,
  timeout_ms = FLEET_TIMEOUT_MS,
  stop?: AbortSignal,
  timer: Timer = systemTimer,
): Promise<FleetLocal> => {
  checkReachName(device);
  const timeout = timer(device, timeout_ms);
  const signal = stop === undefined ? timeout : AbortSignal.any([timeout, stop]);
  const limits = { timeout_s: Math.max(1, Math.ceil(timeout_ms / 1000)), signal };
  try {
    return decodeLocal(
      device,
      linkAnswer(await linkTo(settings, device).call("fleet_local", params, limits)),
    );
  } catch (error) {
    if (!timeout.aborted) throw error;
    throw timedOut(device, timeout_ms);
  }
};

const OUTDATED = 'Unknown call "fleet_local"';

// A skill too old for the fleet view refuses the view's own call: with the link handshake it
// answers `unsupported` naming the op, from before it with its usage refusal. Either way the
// row names the skill and the fix, not the raw refusal.
const failureOf = (device: string, error: unknown): string => {
  if (!(error instanceof Refusal)) throw error;
  const { code, message, details } = error.body;
  const outdated =
    (code === "invalid_arguments" && message.includes(OUTDATED)) ||
    (code === "unsupported" && details?.["op"] === "fleet_local");
  if (outdated) {
    return `skill_outdated: the skill there predates the fleet view; run device("${device}").install()`;
  }
  return `${code}: ${message}`;
};

// A listed name of this machine, under any name the machine rule takes (machines.ts), asks for it.
const localPart = (
  machines: FleetParams["machines"],
  here: string,
  sources: Sources | undefined,
): boolean => {
  if (
    machines === undefined ||
    machines === "all" ||
    machines === "local" ||
    machines.includes(LOCAL) ||
    machines.includes(here)
  )
    return true;
  if (!sources) return false;
  return machines.some((name) => {
    try {
      return machineIn(sources, name).kind === "here";
    } catch (error) {
      if (error instanceof Refusal) return false;
      throw error;
    }
  });
};

const sourcesOf = (member: Member | undefined) =>
  member?.sources === undefined ? {} : { sources: member.sources };

/** One machine's row and the nodes it reported. */
export type FleetPart = {
  readonly row: FleetMachine;
  readonly nodes: readonly FleetNode[];
  readonly aliases?: Readonly<Record<string, Alias>>;
};

/** Which machines one refresh asks: this one, the devices, or both. */
export type FleetScope = "local" | "devices" | "both";

const machineRow = (machine: string, answer: FleetLocal, member?: Member): FleetMachine => ({
  machine,
  ...sourcesOf(member),
  freshness: "live",
  as_of: answer.as_of,
  nodes: answer.nodes.length,
  ...(answer.error === undefined ? {} : { error: answer.error }),
  ...(answer.host_id === undefined ? {} : { host_id: answer.host_id }),
  ...(answer.skill_head === undefined ? {} : { skill_head: answer.skill_head }),
});

/**
 * Each machine's row and nodes, this machine first. Machines are asked at once; one that fails
 * or does not answer in time is a row `unreachable` with its error and no nodes, and never fails
 * the whole answer.
 */
export const fleetParts = async (
  settings: Settings,
  params: FleetParams = {},
  scope: FleetScope = "both",
  signal?: AbortSignal,
): Promise<FleetPart[]> => {
  const now = params.now ?? Date.now;
  const here = machineId(settings.env);
  const asked =
    params.include_archived === undefined ? {} : { include_archived: params.include_archived };
  const timer = params.timer ?? systemTimer;
  const deadline = timer("roster", params.timeout_ms ?? FLEET_TIMEOUT_MS);
  const bounded = signal === undefined ? deadline : AbortSignal.any([deadline, signal]);
  const sources =
    params.machines === "local" || (scope === "local" && !Array.isArray(params.machines))
      ? undefined
      : await readSources(settings, bounded);
  const members =
    scope === "local" || !sources
      ? []
      : await fleetMembers(settings, params.machines, here, bounded, sources);
  const local = scope !== "devices" && localPart(params.machines, here, sources);
  const at = () => new Date(now()).toISOString();
  const answered: { machine: string; state?: string }[] = [];
  const unreachable = (machine: string, error: unknown, member?: Member): FleetPart => ({
    row: {
      machine,
      ...sourcesOf(member),
      freshness: "unreachable",
      as_of: at(),
      nodes: 0,
      error: failureOf(machine, error),
    },
    nodes: [],
  });
  const own = async (): Promise<FleetPart> => {
    const timeout_ms = params.timeout_ms ?? FLEET_TIMEOUT_MS;
    try {
      const answer = await fleetHere(settings, { ...asked, now }, timeout_ms, signal, timer);
      return { row: machineRow(here, answer), nodes: answer.nodes, aliases: answer.aliases };
    } catch (error) {
      return unreachable(here, error);
    }
  };
  const ask = async (member: Member): Promise<FleetPart> => {
    const { machine } = member;
    if (!member.ask) {
      const { freshness, error } = member;
      const row = { machine, ...sourcesOf(member), freshness, as_of: at(), nodes: 0, error };
      return { row, nodes: [] };
    }
    try {
      const answer = await fleetOn(settings, machine, asked, params.timeout_ms, signal, timer);
      answered.push({ machine, ...(member.state === undefined ? {} : { state: member.state }) });
      const row = machineRow(machine, answer, member);
      return { row, nodes: answer.nodes, aliases: answer.aliases };
    } catch (error) {
      return unreachable(machine, error, member);
    }
  };
  const [mine, ...far] = await Promise.all([local ? own() : undefined, ...members.map(ask)]);
  await rememberMembers(settings.stateDir, answered, at());
  return mine === undefined ? far : [mine, ...far];
};

/** The snapshot of some parts: a node reported twice keeps the first (this machine's) copy. */
export const snapshotOf = (parts: readonly FleetPart[], now: () => number): FleetSnapshot => {
  const nodes = new Map<string, FleetNode>();
  for (const part of parts) {
    for (const node of part.nodes) if (!nodes.has(node.id)) nodes.set(node.id, node);
  }
  const aliases = Object.assign({}, ...parts.map((part) => part.aliases ?? {}));
  return assemble(
    parts.map((part) => part.row),
    [...nodes.values()],
    now,
    aliases,
  );
};

/** Every reachable machine's threads in one snapshot; an unreachable machine stays listed. */
export const fleetSnapshot = async (
  settings: Settings,
  params: FleetParams = {},
): Promise<FleetSnapshot> => snapshotOf(await fleetParts(settings, params), params.now ?? Date.now);
