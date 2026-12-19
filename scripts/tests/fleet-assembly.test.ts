import { expect, test } from "bun:test";
import type { FleetNode } from "../src/core/fleet/fleet.ts";
import { renderFleet } from "../src/faces/cli/fleet-render.ts";
import { applyEvent } from "../src/core/fleet/fleet-stream.ts";
import { assemble } from "../src/core/fleet/fleet-tree.ts";
import { deviceKey, type Origin } from "../src/core/thread-store/origin.ts";
import { NOW, now, originBy } from "./support/fleet-fixture.ts";

// Rows built by hand for the assembly alone: only the fields the chain reads matter.
const bare = (id: string, extra: Partial<FleetNode> = {}): FleetNode => {
  const [machine = "", threadId = ""] = id.split("/");
  const origin: Origin = originBy(undefined, id);
  return {
    id,
    machine,
    thread: threadId,
    name: threadId,
    harness: "echo",
    model: "m1",
    cwd: "/w",
    workspace: "/w",
    status: "idle",
    freshness: "live",
    created_at: "2026-11-24T00:00:00.000Z",
    age_s: 0,
    updated_at: "2026-11-24T00:00:00.000Z",
    turns: 0,
    queued: 0,
    cost_usd: 0,
    tokens: 0,
    watched: 0,
    origin,
    ancestors: [],
    truncated: false,
    root: id,
    children: [],
    transport: "local",
    ...extra,
  };
};

const aliasFor = (target: string, parent?: string, root = target) => ({
  node: target,
  origin: { ...originBy(parent, root), ancestors: parent === undefined ? [] : [parent] },
  recorded_at: "2026-11-24T00:00:00.000Z",
});

test("a session's recorded alias wins over a live thread that reports the same session", () => {
  const live = bare("alpha/live", { session_id: "shared" });
  const child = bare("alpha/child", { parent: "session:shared" });

  const snapshot = assemble([], [live, child], now, { shared: aliasFor("alpha/closed") });

  expect(snapshot.nodes.find((each) => each.id === "alpha/child")?.parent).toBe("alpha/closed");
  expect(snapshot.nodes.find((each) => each.id === "alpha/live")?.children).toEqual([]);
});

test("closed sessions resolve through their aliases all the way up", () => {
  const top = bare("alpha/top");
  const child = bare("alpha/child", { parent: "session:s2" });
  const aliases = {
    s1: aliasFor("alpha/p1", "alpha/top", "alpha/top"),
    s2: aliasFor("alpha/p2", "session:s1", "session:s1"),
  };

  const snapshot = assemble([], [top, child], now, aliases);

  expect(snapshot.nodes.find((each) => each.id === "alpha/child")).toMatchObject({
    parent: "alpha/p2",
    ancestors: ["alpha/top", "alpha/p1", "alpha/p2"],
    root: "alpha/top",
    truncated: false,
  });
});

test("a chain longer than the cap keeps the newest ancestors and says it was cut", () => {
  const chain = Array.from({ length: 34 }, (_, index) =>
    bare(`alpha/n${index}`, index === 0 ? {} : { parent: `alpha/n${index - 1}` }),
  );

  const snapshot = assemble([], chain, now);

  const leaf = snapshot.nodes.find((each) => each.id === "alpha/n33");
  expect(leaf?.ancestors).toHaveLength(32);
  expect(leaf?.ancestors[0]).toBe("alpha/n1");
  expect(leaf?.truncated).toBe(true);
  expect(leaf?.root).toBe("alpha/n0");
});

test("a machine that appears with a thread counts it once in a watch", () => {
  const empty = assemble([], [], now);
  const at = "2026-11-24T01:00:00.000Z";
  const far = { machine: "far", freshness: "live" as const, as_of: at, nodes: 1 };

  const seen = applyEvent(empty, { seq: 2, at, kind: "machine", machine: far }, now);
  const filled = applyEvent(seen, { seq: 3, at, kind: "upsert", node: bare("far/a") }, now);

  expect(filled.machines).toEqual([{ ...far, nodes: 1 }]);
  expect(renderFleet(filled, { now: NOW }).split("\n")[0]).toBe("far  live  1 threads");
});

// A machine name longer than an address carries: a skill from before sisyphuslabs/omo-harness-skill#87 cut it to 63 characters
// for its id, where deviceKey now ends it in a hash.
const LONG = `build-${"a".repeat(57)}-east`;
const CUT = LONG.slice(0, 63);
const [T1, T2] = ["01900000-0000-7000-8000-000000000001", "01900000-0000-7000-8000-000000000002"];

test("a parent recorded under the id a skill from before sisyphuslabs/omo-harness-skill#87 gave its machine is that machine's node of the same thread", () => {
  const parent = bare(`${deviceKey(LONG)}/${T1}`);
  const child = bare(`${deviceKey(LONG)}/${T2}`, { parent: `${CUT}/${T1}` });

  const snapshot = assemble([], [parent, child], now);

  expect({
    parent: snapshot.nodes.find((each) => each.id === child.id)?.parent,
    children: snapshot.nodes.find((each) => each.id === parent.id)?.children,
    external: snapshot.external,
  }).toEqual({ parent: parent.id, children: [child.id], external: [] });
});

test("a node an older skill reports under the id it cut a long machine name to counts on the row of that name", () => {
  const row = { machine: LONG, freshness: "live" as const, as_of: "", nodes: 0 };

  const snapshot = assemble([row], [bare(`${CUT}/${T1}`)], now);

  expect(snapshot.machines.map((each) => each.nodes)).toEqual([1]);
});

test("a watch's machine count follows the node events", () => {
  const empty = assemble([{ machine: "alpha", freshness: "live", as_of: "", nodes: 0 }], [], now);
  const at = "2026-11-24T01:00:00.000Z";

  const added = applyEvent(empty, { seq: 2, at, kind: "upsert", node: bare("alpha/a") }, now);
  const again = applyEvent(added, { seq: 3, at, kind: "upsert", node: bare("alpha/a") }, now);
  const gone = applyEvent(again, { seq: 4, at, kind: "remove", id: "alpha/a" }, now);

  expect([added, again, gone].map((each) => each.machines[0]?.nodes)).toEqual([1, 1, 0]);
});
