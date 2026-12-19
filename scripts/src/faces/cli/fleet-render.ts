import {
  device_key,
  type FleetExternal,
  type FleetNode,
  type FleetSnapshot,
} from "../../../sdk.ts";

type RenderOptions = { readonly width?: number; readonly now: number };

const pad = (value: number): string => String(value).padStart(2, "0");

/** `45s`, `12m03s`, `3h04m`, `2d05h`. */
export const duration = (total: number): string => {
  const s = Math.max(0, Math.floor(total));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${pad(s % 60)}s`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h${pad(Math.floor(s / 60) % 60)}m`;
  return `${Math.floor(s / 86_400)}d${pad(Math.floor(s / 3600) % 24)}h`;
};

const elapsed = (at: string, now: number): string => duration((now - Date.parse(at)) / 1000);

const engine = (node: FleetNode): string => {
  // A row whose source cannot tell the model says so with `?`.
  const model = `/${node.model ?? "?"}`;
  return `${node.harness}${model}${node.reasoning === undefined ? "" : `:${node.reasoning}`}`;
};

const lastOf = (node: FleetNode): string[] => {
  const { last } = node;
  if (last === undefined) return [];
  const parts = [`last ${last.status}`];
  if (last.duration_s !== undefined) parts.push(duration(last.duration_s));
  if (last.cost_usd !== undefined) parts.push(`$${last.cost_usd.toFixed(2)}`);
  return [parts.join(" ")];
};

// A line names its machine unless the line it hangs under (a node or a creator header) already
// named the same machine.
const sameMachine = (machine: string, above: string | undefined): boolean =>
  above !== undefined && device_key(machine) === device_key(above);

// Time-derived fields are computed from `now` here, so a watch that re-renders stays current
// without the stream sending an update for every passing second.
const nodeLine = (node: FleetNode, above: string | undefined, now: number): string => {
  // Only a known state is printed as one: no row says idle without knowing it.
  const running =
    node.current?.status === "running"
      ? `running for ${elapsed(node.current.started_at, now)}`
      : node.status === "unknown"
        ? "?"
        : node.status === "running"
          ? "running"
          : node.status === "inactive"
            ? "stopped"
            : "idle";
  return [
    `${node.thread.slice(-8)} ${node.name}`,
    engine(node),
    node.status,
    running,
    `age ${elapsed(node.created_at, now)}`,
    ...lastOf(node),
    ...(node.watched !== null && node.watched > 0 ? [`watched ${node.watched}`] : []),
    ...(sameMachine(node.machine, above) ? [] : [`@${node.machine}`]),
  ].join("  ");
};

const machineLine = (snapshot: FleetSnapshot): string[] =>
  snapshot.machines.map((row) =>
    [
      row.machine,
      row.freshness,
      `${row.nodes} threads`,
      ...(row.error === undefined ? [] : [row.error]),
    ].join("  "),
  );

/** The fleet as text: one line per machine, then every tree under its root or outside creator. */
export const renderFleet = (snapshot: FleetSnapshot, options: RenderOptions): string => {
  const byId = new Map(snapshot.nodes.map((node) => [node.id, node]));
  const lines = machineLine(snapshot);
  const seen = new Set<string>();
  const branch = (ids: readonly string[], above: string | undefined, indent: string): void => {
    ids.forEach((id, index) => {
      const node = byId.get(id);
      if (node === undefined || seen.has(id)) return;
      seen.add(id);
      const end = index === ids.length - 1;
      lines.push(`${indent}${end ? "└─ " : "├─ "}${nodeLine(node, above, options.now)}`);
      branch(node.children, node.machine, `${indent}${end ? "   " : "│  "}`);
    });
  };
  const external = (creator: FleetExternal): void => {
    lines.push(`${creator.id} (${creator.kind})  @${creator.machine}`);
    branch(creator.children, creator.machine, "");
  };
  snapshot.external.forEach(external);
  for (const id of snapshot.roots) {
    const node = byId.get(id);
    if (node === undefined) continue;
    seen.add(id);
    lines.push(nodeLine(node, undefined, options.now));
    branch(node.children, node.machine, "");
  }
  const { width } = options;
  return (width === undefined ? lines : lines.map((line) => line.slice(0, width))).join("\n");
};
