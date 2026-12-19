import { deviceKey } from "../../device/roster.ts";
import type { FleetExternal, FleetMachine, FleetNode, FleetSnapshot } from "./fleet.ts";
import type { Alias } from "../subagents/lineage.ts";
import { ANCESTORS_CAP, cutKey, sameNode } from "../thread-store/origin.ts";

const byCreation = (a: { created_at: string }, b: { created_at: string }): number =>
  a.created_at.localeCompare(b.created_at);

type Chain = {
  readonly ancestors: readonly string[];
  readonly root: string;
  readonly truncated: boolean;
};

// A parent named by a session id (`session:<id>`) or a bare thread id is the thread that ran
// under that id. The alias its creating machine wrote at create time is authoritative; a live
// node with that thread or session id is the answer only when no alias exists. A node id written
// under the id a skill from before sisyphuslabs/omo-harness-skill#87 gave its machine is that machine's node of the same thread.
const resolver = (nodes: readonly FleetNode[], aliases: Readonly<Record<string, Alias>>) => {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const nodeOf = (id: string): FleetNode | undefined =>
    byId.get(id) ?? nodes.find((node) => sameNode(id, node.id));
  return (id: string): { readonly id: string; readonly alias?: Alias } | undefined => {
    const found = nodeOf(id);
    if (found !== undefined) return { id: found.id };
    const bare = id.startsWith("session:") ? id.slice("session:".length) : id;
    if (bare.includes(":") || bare.includes("/")) return undefined;
    const alias = aliases[bare];
    if (alias !== undefined) return { id: nodeOf(alias.node)?.id ?? alias.node, alias };
    const live = nodes.find((node) => node.thread === bare || node.session_id === bare);
    return live === undefined ? undefined : { id: live.id };
  };
};

const chainIn = ({ ancestors, root, truncated }: Chain): Chain => ({ ancestors, root, truncated });

const extend = (above: Chain, parent: string): Chain => {
  const ancestors = [...above.ancestors, parent];
  const cut = ancestors.length > ANCESTORS_CAP;
  return {
    ancestors: cut ? ancestors.slice(-ANCESTORS_CAP) : ancestors,
    root: above.root === "" ? parent : above.root,
    truncated: above.truncated || cut,
  };
};

// Each node's view of its chain is its parent's chain plus the parent, so a session resolved to
// a thread hangs the whole branch under that thread's own chain, through closed threads' aliases
// as far up as they lead. The stored origin is untouched.
const rechain = (
  nodes: readonly FleetNode[],
  aliases: Readonly<Record<string, Alias>>,
): FleetNode[] => {
  const resolve = resolver(nodes, aliases);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const chains = new Map<string, Chain>();
  const walking = new Set<string>();
  // The chain above `id` (a node or a thread known only by its alias), its own id excluded.
  const chainOf = (id: string, own: Chain, parent: string | undefined): Chain => {
    const known = chains.get(id);
    if (known !== undefined) return known;
    const target = parent === undefined ? undefined : resolve(parent);
    if (target === undefined || walking.has(id)) return chainIn(own);
    walking.add(id);
    const above = byId.get(target.id);
    const up =
      above !== undefined
        ? chainOf(above.id, above, above.parent)
        : target.alias === undefined
          ? undefined
          : chainOf(target.id, target.alias.origin, target.alias.origin.parent);
    walking.delete(id);
    const chain = up === undefined ? chainIn(own) : extend(up, target.id);
    chains.set(id, chain);
    return chain;
  };
  return nodes.map((node) => {
    const target = node.parent === undefined ? undefined : resolve(node.parent);
    if (target === undefined) return node;
    const chain = chainOf(node.id, node, node.parent);
    return { ...node, parent: target.id, ...chain };
  });
};

/**
 * One snapshot from the machines' rows: each node's children, the roots (nodes no one created
 * through the harness) and the external creators (sessions, terminals and threads that are not
 * rows here) with the nodes they created. `aliases` resolve a session a thread ran under to that
 * thread.
 */
export const assemble = (
  machines: FleetMachine[],
  nodes: FleetNode[],
  now: () => number,
  aliases: Readonly<Record<string, Alias>> = {},
): FleetSnapshot => {
  const sorted = rechain(
    [...nodes].sort((a, b) => byCreation(a, b) || a.id.localeCompare(b.id)),
    aliases,
  ).map((node) => ({ ...node, children: new Array<string>() }));
  const byId = new Map(sorted.map((node) => [node.id, node]));
  const external = new Map<string, FleetExternal>();
  for (const node of sorted) {
    const { parent } = node;
    if (parent === undefined) continue;
    const above = byId.get(parent);
    if (above !== undefined) {
      above.children.push(node.id);
      continue;
    }
    const known = external.get(parent);
    if (known !== undefined) known.children.push(node.id);
    else {
      const { by } = node.origin;
      const kind = by.id === parent ? by.kind : "harness_thread";
      const machine = by.id === parent ? by.machine : (parent.split("/")[0] ?? "");
      external.set(parent, { id: parent, kind, machine, children: [node.id] });
    }
  }
  // A row counts the nodes whose home it is (the controller of a relay thread), from the node set
  // itself, so a count never drifts from the rows it describes. Homes are compared by machine id
  // (`deviceKey`), the key the rows were merged by, so any spelling of a machine counts on its row.
  // A home no row has, which is the id a skill from before sisyphuslabs/omo-harness-skill#87 cut one row's name to (`cutKey`),
  // counts on that row.
  const keys = new Set(machines.map((row) => deviceKey(row.machine)));
  const homeOf = (machine: string): string => {
    const key = deviceKey(machine);
    if (keys.has(key)) return key;
    const [row, ...more] = machines.filter((each) => cutKey(each.machine) === key);
    return row !== undefined && more.length === 0 ? deviceKey(row.machine) : key;
  };
  const homes = new Map<string, number>();
  for (const node of sorted) {
    const key = homeOf(node.controller ?? node.machine);
    homes.set(key, (homes.get(key) ?? 0) + 1);
  }
  return {
    as_of: new Date(now()).toISOString(),
    machines: machines.map((row) => ({ ...row, nodes: homes.get(deviceKey(row.machine)) ?? 0 })),
    nodes: sorted,
    roots: sorted.filter((node) => node.parent === undefined).map((node) => node.id),
    external: [...external.values()],
  };
};
