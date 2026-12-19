import {
  fleetParts,
  snapshotOf,
  type FleetParams,
  type FleetPart,
  type FleetScope,
} from "../../device/fleet.ts";
import type { Settings } from "../env-secrets/env.ts";
import { assertNever } from "../primitives/result.ts";
import type { FleetMachine, FleetNode, FleetSnapshot } from "./fleet.ts";
import { assemble } from "./fleet-tree.ts";

export type FleetEvent = { readonly seq: number; readonly at: string } & (
  | { readonly kind: "snapshot"; readonly snapshot: FleetSnapshot }
  | { readonly kind: "upsert"; readonly node: FleetNode }
  | { readonly kind: "remove"; readonly id: string }
  | { readonly kind: "machine"; readonly machine: FleetMachine }
  | { readonly kind: "resync"; readonly snapshot: FleetSnapshot }
);

/** The time a stream reads and waits on, injected so a test steps it without waiting. */
export type FleetClock = {
  readonly now: () => number;
  /** Resolves after `ms`, or at once when `signal` aborts; leaves no timer behind either way. */
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

export type FleetStreamParams = FleetParams & {
  /** How often this machine's threads are read again. Default 2 s. */
  readonly local_interval_ms?: number;
  /** How often the devices are asked again. Default 10 s. */
  readonly device_interval_ms?: number;
  readonly signal?: AbortSignal;
  readonly clock?: FleetClock;
};

const LOCAL_INTERVAL_MS = 2_000;
const DEVICE_INTERVAL_MS = 10_000;
/** A consumer this many events behind is sent one `resync` snapshot instead of the backlog. */
export const BACKLOG_CAP = 64;

export const systemClock: FleetClock = {
  now: Date.now,
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    }),
};

// Time-derived fields change every second on their own; a consumer computes them from
// `started_at` and `created_at`, so they never make a node count as changed.
const stable = (node: FleetNode): string => {
  const { age_s: _age, current, ...rest } = node;
  if (current === undefined) return JSON.stringify(rest);
  const { running_for_s: _running, ...turn } = current;
  return JSON.stringify({ ...rest, current: turn });
};

// A machine event says the machine itself changed (reachable or not, its error, its skill), not
// that it reported another row, which the node events already say.
const rowKey = ({ as_of: _at, nodes: _count, ...rest }: FleetMachine): string =>
  JSON.stringify(rest);

type Change =
  | { readonly kind: "upsert"; readonly node: FleetNode }
  | { readonly kind: "remove"; readonly id: string }
  | { readonly kind: "machine"; readonly machine: FleetMachine };

// The machines one refresh asked replace their earlier parts. A machine that stopped answering
// keeps its last nodes, marked `cached`, so the picture never silently shrinks.
const replaceParts = (before: readonly FleetPart[], fresh: readonly FleetPart[]): FleetPart[] => {
  const kept = (part: FleetPart): FleetPart => {
    if (part.row.freshness !== "unreachable") return part;
    const earlier = before.find((each) => each.row.machine === part.row.machine);
    const nodes = (earlier?.nodes ?? []).map((node) => ({ ...node, freshness: "cached" as const }));
    return {
      row: part.row,
      nodes,
      ...(earlier?.aliases === undefined ? {} : { aliases: earlier.aliases }),
    };
  };
  const named = new Map(fresh.map((part) => [part.row.machine, kept(part)]));
  const merged = before.map((part) => named.get(part.row.machine) ?? part);
  const added = fresh.filter(
    (part) => !before.some((each) => each.row.machine === part.row.machine),
  );
  return [...merged, ...added.map(kept)];
};

const changes = (before: FleetSnapshot, after: FleetSnapshot): Change[] => {
  const out: Change[] = [];
  const rows = new Map(before.machines.map((row) => [row.machine, rowKey(row)]));
  for (const row of after.machines) {
    if (rows.get(row.machine) !== rowKey(row)) out.push({ kind: "machine", machine: row });
  }
  const nodes = new Map(before.nodes.map((node) => [node.id, stable(node)]));
  for (const node of after.nodes) {
    if (nodes.get(node.id) !== stable(node)) out.push({ kind: "upsert", node });
  }
  const kept = new Set(after.nodes.map((node) => node.id));
  for (const node of before.nodes)
    if (!kept.has(node.id)) out.push({ kind: "remove", id: node.id });
  return out;
};

/** A snapshot with one event applied: what a consumer of the stream holds after it. */
export const applyEvent = (
  snapshot: FleetSnapshot,
  event: FleetEvent,
  now: () => number,
): FleetSnapshot => {
  switch (event.kind) {
    case "snapshot":
    case "resync":
      return event.snapshot;
    case "machine": {
      const known = snapshot.machines.some((row) => row.machine === event.machine.machine);
      const machines = known
        ? snapshot.machines.map((row) =>
            row.machine === event.machine.machine ? event.machine : row,
          )
        : [...snapshot.machines, event.machine];
      return assemble(machines, snapshot.nodes, now);
    }
    case "upsert":
    case "remove": {
      const id = event.kind === "upsert" ? event.node.id : event.id;
      const nodes = snapshot.nodes.filter((node) => node.id !== id);
      const next = event.kind === "upsert" ? [...nodes, event.node] : nodes;
      return assemble(snapshot.machines, next, now);
    }
    default:
      return assertNever(event);
  }
};

const stamp = (now: () => number) => new Date(now()).toISOString();

/**
 * The fleet as it changes: a `snapshot` first, then `machine`, `upsert` and `remove` events in
 * order, `seq` rising by one from 1. This machine is read every `local_interval_ms`, the devices
 * are asked every `device_interval_ms`. The stream reads on whether or not the consumer pulls; a
 * consumer more than BACKLOG_CAP events behind gets one `resync` snapshot instead. Aborting the
 * signal, or leaving the loop, ends it and every wait it holds.
 */
export async function* fleetEvents(
  settings: Settings,
  params: FleetStreamParams = {},
): AsyncGenerator<FleetEvent> {
  const { clock = systemClock, signal: outer, ...asked } = params;
  const stop = new AbortController();
  const signal = outer === undefined ? stop.signal : AbortSignal.any([outer, stop.signal]);
  const wanted: FleetParams = { ...asked, now: clock.now };
  let parts = await fleetParts(settings, wanted, "both", signal);
  let current = snapshotOf(parts, clock.now);
  let seq = 0;
  const queue: FleetEvent[] = [];
  let wake: (() => void) | undefined;
  let failure: { readonly error: unknown } | undefined;
  const push = (event: Change | { kind: "snapshot"; snapshot: FleetSnapshot }): void => {
    // Past the cap the backlog is replaced by a resync anyway, so nothing more is kept.
    if (queue.length > BACKLOG_CAP) return;
    seq += 1;
    queue.push({ seq, at: stamp(clock.now), ...event });
  };
  const refresh = async (scope: FleetScope): Promise<void> => {
    const fresh = await fleetParts(settings, wanted, scope, signal);
    if (signal.aborted) return;
    parts = replaceParts(parts, fresh);
    const next = snapshotOf(parts, clock.now);
    for (const change of changes(current, next)) push(change);
    current = next;
  };
  const produce = async (): Promise<void> => {
    const localEvery = asked.local_interval_ms ?? LOCAL_INTERVAL_MS;
    const deviceEvery = asked.device_interval_ms ?? DEVICE_INTERVAL_MS;
    let nextLocal = clock.now() + localEvery;
    let nextDevices = clock.now() + deviceEvery;
    while (!signal.aborted) {
      await clock.sleep(Math.max(0, Math.min(nextLocal, nextDevices) - clock.now()), signal);
      if (signal.aborted) return;
      const at = clock.now();
      if (at >= nextLocal) {
        await refresh("local");
        nextLocal = at + localEvery;
      }
      if (at >= nextDevices) {
        await refresh("devices");
        nextDevices = at + deviceEvery;
      }
      wake?.();
    }
  };
  push({ kind: "snapshot", snapshot: current });
  const producing = produce().catch((error: unknown) => {
    failure = { error };
    wake?.();
  });
  try {
    while (!signal.aborted) {
      if (queue.length > BACKLOG_CAP) {
        queue.length = 0;
        seq += 1;
        yield { seq, at: stamp(clock.now), kind: "resync", snapshot: current };
        continue;
      }
      const next = queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (failure !== undefined) throw failure.error;
      const woken = new Promise<void>((resolve) => {
        wake = resolve;
      });
      const ended = (): void => wake?.();
      signal.addEventListener("abort", ended, { once: true });
      await woken;
      signal.removeEventListener("abort", ended);
      wake = undefined;
    }
  } finally {
    stop.abort();
    await producing;
  }
}
