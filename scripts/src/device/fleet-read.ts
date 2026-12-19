import { join } from "node:path";
import type { Settings } from "../core/env-secrets/env.ts";
import { hostId } from "../core/fleet/host-id.ts";
import { scanLocal, type FleetNode } from "../core/fleet/fleet.ts";
import type { Alias } from "../core/subagents/lineage.ts";
import { machineId } from "../core/thread-store/origin.ts";
import { Refusal } from "../core/primitives/result.ts";
import { checkReachName } from "../core/thread-store/target.ts";
import { decodeLocal } from "./fleet-decode.ts";
import { capture } from "./reach.ts";
import type { Params } from "./client-types.ts";
import { answered as linkAnswer, linkTo } from "../link/link.ts";

export type FleetLocalParams = Params<"fleet_local">;

export type Timer = (machine: string, ms: number) => AbortSignal;

export const systemTimer: Timer = (_machine, ms) => AbortSignal.timeout(ms);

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

export const FLEET_TIMEOUT_MS = 20_000;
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

// This machine's rows under the deadline every machine has: a read that outlives it is cut off,
// and one that ends first stops listening for it.
export const fleetHere = async (
  settings: Settings,
  params: FleetLocalParams & { readonly now: () => number },
  timeout_ms: number,
  stop: AbortSignal | undefined,
  timer: Timer,
): Promise<FleetLocal> => {
  const here = machineId(settings.env);
  const timeout = timer(here, timeout_ms);
  const signal = stop === undefined ? timeout : AbortSignal.any([timeout, stop]);
  const cut = Promise.withResolvers<never>();
  const abort = () =>
    cut.reject(
      timeout.aborted
        ? timedOut(here, timeout_ms)
        : new Refusal("device_unavailable", `${here} was not read: the fleet read stopped.`),
    );
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([fleetLocal(settings, { ...params, signal }), cut.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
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
