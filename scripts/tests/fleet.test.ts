import { afterEach, beforeEach, expect, test } from "bun:test";
import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localNodes, scanLocal } from "../src/core/fleet/fleet.ts";
import { fleetSnapshot } from "../src/device/fleet.ts";
import { assemble } from "../src/core/fleet/fleet-tree.ts";
import { writeJson } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { turnFiles } from "../src/core/thread-store/turns.ts";
import {
  fleetSettings,
  MACHINE,
  node,
  now,
  only,
  originBy,
  threadIn,
} from "./support/fleet-fixture.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

const settings = () => fleetSettings(rig);
const thread = (patch?: (id: string) => Record<string, unknown>) => threadIn(rig, patch);

const turn = async (dir: string, claimed?: string, result?: Record<string, unknown>) => {
  const request = await rig.queue(dir, "hidden message");
  const files = turnFiles(dir, TurnId(request.turn_id));
  if (claimed !== undefined) await writeJson(files.claim, { pid: 1, at: claimed, intent: "run" });
  if (result !== undefined) {
    await writeJson(files.result, { turn_id: request.turn_id, response: "hidden", ...result });
  }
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

test("a thread.json whose thread is not a thread id is skipped and named in the snapshot", async () => {
  const good = await thread();
  const bad = await thread(() => ({ thread: "not-a-uuid" }));

  const snapshot = await fleetSnapshot(settings(), { machines: "local", now });

  expect(snapshot.nodes.map((row) => row.thread)).toEqual([good.id]);
  expect(snapshot.machines[0]?.error).toContain(bad.id);
});

test("a queued fleet snapshot does not borrow a later claim time", async () => {
  const { dir } = await thread();
  const queued = await rig.queue(dir, "first");
  const files = turnFiles(dir, TurnId(queued.turn_id));
  const session = join(dir, "session.json");
  const claimed = new Date(Date.parse(queued.created_at) + 1000).toISOString();
  await writeJson(join(dir, "runner.1.json"), { at: queued.created_at, pid: process.pid });
  expect(Bun.spawnSync(["mkfifo", session]).exitCode).toBe(0);
  // Opening the session for writing meets the scanner after readTurns. Publish
  // the claim before letting the scanner finish reading the session.
  const writer = Bun.spawn([
    "sh",
    "-ec",
    'exec 3>"$1"; printf %s "$2" >"$3"; printf %s "{}" >&3',
    "claim",
    session,
    JSON.stringify({ pid: process.pid, at: claimed, intent: "run" }),
    files.claim,
  ]);
  try {
    const before = only(await localNodes(settings(), { now }));
    expect(await writer.exited).toBe(0);
    expect(before.current).toMatchObject({ status: "queued", started_at: queued.created_at });
    expect(before.current).not.toHaveProperty("running_for_s");
  } finally {
    if (writer.exitCode === null) writer.kill();
    await writer.exited;
    unlinkSync(session);
  }
  const after = only(await localNodes(settings(), { now }));
  expect(after.current).toMatchObject({ status: "running", started_at: claimed });
});

test("fleet current prefers running, then the oldest queued turn, never a lost claim", async () => {
  const { dir } = await thread();
  await turn(dir);
  await turn(dir, "2026-11-24T00:59:00.000Z");
  await turn(dir);
  const runner = join(dir, "runner.1.json");
  await writeJson(runner, { at: new Date().toISOString(), pid: process.pid });
  const live = only(await localNodes(settings(), { now }));
  expect(live.current).toMatchObject({ turn_id: "t0002", status: "running" });
  expect(live.queued).toBe(2);
  unlinkSync(runner);
  const lost = only(await localNodes(settings(), { now }));
  expect(lost.current).toMatchObject({ turn_id: "t0001", status: "queued" });
  expect(lost.queued).toBe(2);
});
