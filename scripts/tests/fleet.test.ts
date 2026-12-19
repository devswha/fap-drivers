import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ThreadTools, ToolAnswer } from "../sdk.ts";
import { resolveSettings } from "../src/core/env.ts";
import { localNodes, scanLocal, type FleetNode } from "../src/core/fleet.ts";
import { renderFleet } from "../src/core/fleet-render.ts";
import { applyEvent } from "../src/core/fleet-stream.ts";
import { fleetSnapshot } from "../src/device/fleet.ts";
import { assemble } from "../src/core/fleet-tree.ts";
import { writeJson } from "../src/core/files.ts";
import { TurnId } from "../src/core/ids.ts";
import type { Origin } from "../src/core/origin.ts";
import { turnFiles } from "../src/core/turns.ts";
import { loadPointers, removePointer, savePointer } from "../src/device/pointers.ts";
import { createWithTools } from "../src/device/tools-create.ts";
import { testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const MACHINE = "build-box";
const NOW = Date.parse("2026-11-24T01:00:00.000Z");
const now = () => NOW;

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

const settings = () => resolveSettings({ env: { ...testEnv(rig), OMO_HARNESS_MACHINE: MACHINE } });

const node = (thread: string) => `${MACHINE}/${thread}`;

const originBy = (parent: string | undefined, root: string): Origin => ({
  by:
    parent === undefined
      ? { kind: "process", id: `process:1@${MACHINE}`, machine: MACHINE }
      : { kind: "harness_thread", id: parent, machine: MACHINE },
  ...(parent === undefined ? {} : { parent }),
  root,
  ancestors: parent === undefined ? [] : [parent],
  truncated: false,
  via: "local",
  recorded_at: "2026-11-24T00:00:00.000Z",
});

// A thread record in the rig's state folder, with `patch` laid over what the rig writes.
const thread = async (patch: (id: string) => Record<string, unknown> = () => ({})) => {
  const dir = await rig.thread({ mode: "print" });
  const id = basename(dir);
  const file = join(dir, "thread.json");
  const record: unknown = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...Object(record), ...patch(id) }));
  return { dir, id };
};

const turn = async (dir: string, claimed?: string, result?: Record<string, unknown>) => {
  const request = await rig.queue(dir, "hidden message");
  const files = turnFiles(dir, TurnId(request.turn_id));
  if (claimed !== undefined) await writeJson(files.claim, { pid: 1, at: claimed, intent: "run" });
  if (result !== undefined) {
    await writeJson(files.result, { turn_id: request.turn_id, response: "hidden", ...result });
  }
};

const only = (nodes: readonly FleetNode[]): FleetNode => {
  const [first, ...rest] = nodes;
  if (first === undefined || rest.length > 0) throw new Error(`${nodes.length} nodes`);
  return first;
};

test("a running turn is timed from its claim and a finished one by its duration", async () => {
  const { dir } = await thread();
  await turn(dir, "2026-11-24T00:10:00.000Z", {
    status: "success",
    ended_at: "2026-11-24T00:12:30.000Z",
    cost_usd: 0.5,
    usage: { total_tokens: 100 },
  });
  await turn(dir, "2026-11-24T00:59:00.000Z");
  // A runner that launched a moment ago still holds the thread, so the claimed turn runs.
  await writeJson(join(dir, "runner.1.json"), { at: new Date().toISOString() });

  const row = only(await localNodes(settings(), { now }));

  expect(row.status).toBe("running");
  expect(row.current).toMatchObject({ turn_id: "t0002", status: "running", running_for_s: 60 });
  expect(row.current).not.toHaveProperty("duration_s");
  expect(row.last).toMatchObject({ turn_id: "t0001", status: "success", duration_s: 150 });
  expect(row.last).not.toHaveProperty("running_for_s");
  expect(row).toMatchObject({ turns: 2, queued: 0, cost_usd: 0.5, tokens: 100 });
  expect(row.runner).toEqual({ live: true });
  expect(JSON.stringify(row)).not.toContain("hidden");
});

test("a three-level chain gives each node its children and one root", async () => {
  const top = await thread();
  const middle = await thread(() => ({ origin: originBy(node(top.id), node(top.id)) }));
  const leaf = await thread(() => ({ origin: originBy(node(middle.id), node(top.id)) }));
  const scan = await localNodes(settings(), { now });

  const snapshot = assemble([], scan, now);

  const children = (id: string) => snapshot.nodes.find((each) => each.thread === id)?.children;
  expect(snapshot.roots).toEqual([node(top.id)]);
  expect(children(top.id)).toEqual([node(middle.id)]);
  expect(children(middle.id)).toEqual([node(leaf.id)]);
  expect(children(leaf.id)).toEqual([]);
  expect(snapshot.external).toEqual([]);
});

test("a thread whose parent is gone keeps its root and lists under the parent as external", async () => {
  const gone = node("01900000-0000-7000-8000-00000000dead");
  const orphan = await thread(() => ({ origin: originBy(gone, "session:top") }));

  const snapshot = assemble([], await localNodes(settings(), { now }), now);

  expect(snapshot.nodes[0]?.root).toBe("session:top");
  expect(snapshot.roots).toEqual([]);
  expect(snapshot.external).toEqual([
    { id: gone, kind: "harness_thread", machine: MACHINE, children: [node(orphan.id)] },
  ]);
});

test("a record from before origins is legacy, under its session", async () => {
  const old = await thread(() => ({ parent_thread: "s-old" }));

  const snapshot = assemble([], await localNodes(settings(), { now }), now);

  expect(snapshot.nodes[0]?.origin.by.kind).toBe("legacy");
  expect(snapshot.external).toEqual([
    { id: "session:s-old", kind: "legacy", machine: MACHINE, children: [node(old.id)] },
  ]);
});

test("an archived thread is left out unless asked for", async () => {
  await thread(() => ({ closed_at: "2026-11-24T00:30:00.000Z" }));

  const shown = await localNodes(settings(), { now });
  const all = await localNodes(settings(), { now, include_archived: true });

  expect(shown).toEqual([]);
  expect(all.map((row) => row.status)).toEqual(["archived"]);
});

test("a corrupt thread is skipped and named, the rest still listed", async () => {
  const good = await thread();
  const bad = await thread();
  writeFileSync(join(bad.dir, "thread.json"), "{}");

  const scan = await scanLocal(settings(), { now });

  expect(scan.nodes.map((row) => row.thread)).toEqual([good.id]);
  expect(scan.errors).toHaveLength(1);
  expect(scan.errors[0]).toContain(bad.id);
});

// Thread tools that list one thread as running and create threads named th-<n>.
const toolsListing = (status: string): ThreadTools => {
  const answer = async (result: Record<string, unknown>): Promise<ToolAnswer> => ({
    details: { result: { kind: "ok", ...result } },
  });
  let made = 0;
  return {
    thread_create: async () => {
      made += 1;
      return answer({ thread: { thread: `th-${made}`, name: "p", status: "running" } });
    },
    thread_list: async () => answer({ threads: [{ thread: "th-1", status, model: "m-live" }] }),
    thread_send: async () => answer({}),
    thread_read: async () => answer({ items: [] }),
    thread_interrupt: async () => answer({}),
    thread_close: async () => answer({ closed: true }),
  };
};

const sessionChild = (session: string) =>
  thread(() => ({
    origin: {
      by: { kind: "omo_session", id: `session:${session}`, machine: MACHINE },
      parent: `session:${session}`,
      root: `session:${session}`,
      ancestors: [`session:${session}`],
      truncated: false,
      via: "local",
      recorded_at: "2026-11-24T00:00:00.000Z",
    },
  }));

test("a tools thread its tools list as running is a live row, and its session's child hangs under it", async () => {
  await savePointer(join(rig.base, "state"), {
    id: Bun.randomUUIDv7(),
    kind: "omo-threads",
    device: "local",
    harness: "omo",
    name: "planner",
    idempotency_key: "k1",
    state: "open",
    last_seen: null,
    thread: "th-1",
  });
  const child = await sessionChild("th-1");
  const tooled = resolveSettings({
    env: { ...testEnv(rig), OMO_HARNESS_MACHINE: MACHINE },
    tools: toolsListing("running"),
  });

  const snapshot = assemble([], await localNodes(tooled, { now }), now);

  const row = (id: string) => snapshot.nodes.find((each) => each.thread === id);
  expect(row("th-1")).toMatchObject({ status: "running", freshness: "live", model: "m-live" });
  expect(row(child.id)).toMatchObject({ parent: node("th-1"), ancestors: [node("th-1")] });
  expect(row("th-1")?.children).toEqual([node(child.id)]);
  expect(snapshot.external).toEqual([]);
});

test("a closed tools thread still leads its session's child to the chain above it", async () => {
  const top = await thread();
  const env = { ...testEnv(rig), OMO_HARNESS_MACHINE: MACHINE, OMO_HARNESS_THREAD: top.id };
  const tools = toolsListing("idle");
  const made = await createWithTools(resolveSettings({ env, tools }), tools, {
    harness: "omo",
    name: "child",
  });
  const stateDir = join(rig.base, "state");
  for (const pointer of await loadPointers(stateDir)) await removePointer(stateDir, pointer);
  const child = await sessionChild(made.thread.thread);

  const scan = await scanLocal(settings(), { now });
  const snapshot = assemble([], scan.nodes, now, scan.aliases);

  const row = snapshot.nodes.find((each) => each.thread === child.id);
  expect(row).toMatchObject({
    parent: node(made.thread.thread),
    ancestors: [node(top.id), node(made.thread.thread)],
    root: node(top.id),
  });
  expect(row?.origin.parent).toBe(`session:${made.thread.thread}`);
});

test("a relay thread's row names the device it runs on and the machine that controls it", async () => {
  const relayed = await thread(() => ({ device: "id-target", device_name: "target-box" }));

  const row = only(await localNodes(settings(), { now }));

  expect(row).toMatchObject({
    id: node(relayed.id),
    machine: "target-box",
    controller: MACHINE,
    transport: "relay",
  });
});

test("a thread.json that is not JSON at all is skipped and named, the rest still listed", async () => {
  const good = await thread();
  const bad = await thread();
  writeFileSync(join(bad.dir, "thread.json"), "{");

  const scan = await scanLocal(settings(), { now });

  expect(scan.nodes.map((row) => row.thread)).toEqual([good.id]);
  expect(scan.errors.join(" ")).toContain(bad.id);
});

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

test("a watch's machine count follows the node events", () => {
  const empty = assemble([{ machine: "alpha", freshness: "live", as_of: "", nodes: 0 }], [], now);
  const at = "2026-11-24T01:00:00.000Z";

  const added = applyEvent(empty, { seq: 2, at, kind: "upsert", node: bare("alpha/a") }, now);
  const again = applyEvent(added, { seq: 3, at, kind: "upsert", node: bare("alpha/a") }, now);
  const gone = applyEvent(again, { seq: 4, at, kind: "remove", id: "alpha/a" }, now);

  expect([added, again, gone].map((each) => each.machines[0]?.nodes)).toEqual([1, 1, 0]);
});

test("a thread.json whose thread is not a thread id is skipped and named in the snapshot", async () => {
  const good = await thread();
  const bad = await thread(() => ({ thread: "not-a-uuid" }));

  const snapshot = await fleetSnapshot(settings(), { machines: "local", now });

  expect(snapshot.nodes.map((row) => row.thread)).toEqual([good.id]);
  expect(snapshot.machines[0]?.error).toContain(bad.id);
});
