import type { Settings } from "../core/env-secrets/env.ts";
import { Refusal } from "../core/primitives/result.ts";
import { ownNames } from "./machine-drafts.ts";
import { confirmed } from "./machine-probe.ts";
import { machineIn, readSources, type Machine, type Sources } from "./machines.ts";
import { LOCAL } from "./reach.ts";

/** One snapshot for placement, alias replay and argument validation under the claim lock. */
export type CreateMachine = {
  readonly machine: Machine;
  readonly names: readonly string[];
  readonly reachFor: (spelling: string) => string | undefined;
  readonly owns: (name: string) => boolean;
};
export const createMachine = async (settings: Settings, name: string): Promise<CreateMachine> => {
  const sources: Sources =
    name === LOCAL
      ? { self: ownNames(settings), reach: [], relay: "not read" }
      : await readSources(settings);
  const raw = machineIn(sources, name);
  const machine = raw.unverified ? await confirmed(settings, name, raw) : raw;
  const spellings = new Set([name, machine.name, ...machine.names, ...machine.relay]);
  if (typeof sources.reach !== "string")
    for (const row of sources.reach) {
      spellings.add(row.name);
      if (row.host) spellings.add(row.host);
    }
  if (typeof sources.relay !== "string")
    for (const row of sources.relay.rows) spellings.add(row.name);
  const owns = (spelling: string) => {
    if (spelling === name) return true;
    try {
      const other = machineIn(sources, spelling);
      return (
        other.id === machine.id &&
        other.kind === machine.kind &&
        (machine.relay.length !== 1 || other.relay.length <= 1) &&
        (!other.unverified || other.reach === raw.reach)
      );
    } catch (error) {
      if (error instanceof Refusal && error.body.code === "ambiguous_target") return false;
      throw error;
    }
  };
  const reachFor = (spelling: string) => {
    if (machine.reach !== undefined || spelling === name) return machine.reach;
    if (!owns(spelling)) return undefined;
    const other = machineIn(sources, spelling);
    return other.unverified ? undefined : other.reach;
  };
  return { machine, names: [...spellings].filter(owns), owns, reachFor };
};
