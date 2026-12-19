import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { decodeLocal } from "../src/device/fleet-decode.ts";
import { savePointer } from "../src/device/pointers.ts";
import { join } from "node:path";
import type { Harness } from "../sdk.ts";
import { ok, quietAll } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const HERE = "build-box";

let rig: Rig;
let reach: Reach;
let clients: Harness[];

beforeEach(() => {
  rig = makeRig();
  clients = [];
});

const over = (transport: "ssh" | "hc"): Reach => {
  reach = makeReach(rig, transport);
  clients.push(reach.there);
  return reach;
};

afterEach(async () => {
  await Promise.all(clients.map(quietAll));
  rig.dispose();
});

const caller = (extra: Record<string, string> = {}) => {
  const client = reach.client({
    OMO_HARNESS_MACHINE: HERE,
    FAKE_REMOTE_MACHINE: "far-box",
    ...extra,
  });
  clients.push(client);
  return client;
};

// An ssh that never answers for slow-box and answers old-box as a skill from before the fleet
// view does; every other device is the stand-in's far home.
const fleetOfThree = () =>
  reach.program(
    "ssh",
    [
      'if [ "$5" = slow-box ]; then exec sleep 600; fi',
      'if [ "$5" = old-box ]; then',
      `  echo '{"kind":"error","error":{"code":"invalid_arguments","message":"Unknown call \\"fleet_local\\"."}}'`,
      "  exit 0",
      "fi",
      `exec '${join(rig.base, "reach-bin", "ssh")}' "$@"`,
    ].join("\n"),
  );

test("a snapshot lists every machine asked, the silent and the outdated ones as unreachable", async () => {
  over("ssh");
  const far = ok(await caller().device("far-box").thread_create({ harness: "echo", name: "away" }));
  const client = caller({ PATH: fleetOfThree() });

  const snapshot = ok(
    // slow-box's deadline has passed before it is asked; every other machine has the default.
    await client.fleet({
      machines: ["local", "far-box", "slow-box", "old-box"],
      timer: (machine, ms) =>
        machine === "slow-box" ? AbortSignal.abort() : AbortSignal.timeout(ms),
    }),
  );

  const row = (machine: string) => snapshot.machines.find((each) => each.machine === machine);
  expect(snapshot.machines.map((each) => each.machine)).toEqual([
    HERE,
    "far-box",
    "slow-box",
    "old-box",
  ]);
  expect(row(HERE)).toMatchObject({ freshness: "live", nodes: 0 });
  expect(row("far-box")).toMatchObject({ freshness: "live", nodes: 1 });
  expect(row("slow-box")).toMatchObject({ freshness: "unreachable", nodes: 0 });
  expect(row("slow-box")?.error).toContain("did not answer within");
  expect(row("old-box")?.error).toStartWith("skill_outdated:");
  expect(snapshot.nodes.map((node) => node.id)).toEqual([`far-box/${far.thread.thread}`]);
});

test("a thread created from a harness thread on another machine is that thread's child", async () => {
  over("ssh");
  const here = caller();
  const parent = ok(await here.thread_create({ harness: "echo", name: "parent" })).thread.thread;
  const child = ok(
    await caller({ OMO_HARNESS_THREAD: parent })
      .device("far-box")
      .thread_create({ harness: "echo", name: "child" }),
  ).thread.thread;

  const snapshot = ok(await here.fleet({ machines: ["local", "far-box"] }));

  const top = snapshot.nodes.find((node) => node.thread === parent);
  const below = snapshot.nodes.find((node) => node.thread === child);
  expect(top?.children).toEqual([`far-box/${child}`]);
  expect(below?.origin.by).toMatchObject({ kind: "harness_thread", id: `${HERE}/${parent}` });
  expect(below?.root).toBe(top?.root ?? "");
  expect(snapshot.roots).toEqual([`${HERE}/${parent}`]);
});

test("by default every roster row is listed, and only the connected ones are asked", async () => {
  const roster = JSON.stringify({
    machines: [
      { name: "far-box", state: "connected" },
      { name: "off-box", state: "disconnected" },
    ],
  });
  const client = over("hc").client({ OMO_HARNESS_MACHINE: HERE, FAKE_HC_MACHINES: roster });
  clients.push(client);

  const snapshot = ok(await client.fleet());

  expect(snapshot.machines.map((each) => [each.machine, each.freshness, each.error])).toEqual([
    [HERE, "live", undefined],
    ["far-box", "live", undefined],
    ["off-box", "unreachable", "roster:disconnected"],
  ]);
});

// The account relay lists the roster's machines again under its own names: another case, a
// `.local` host in a label, and this machine's name on a second device of the account.
const RELAY = JSON.stringify([
  { id: "r0", name: "omo CLI on build-box.local", self: true, online: true },
  { id: "r1", name: "Far-Box", online: true },
  { id: "r2", name: "omo CLI on far-box.local", online: true },
  { id: "r3", name: "IDLE-BOX", online: true },
  { id: "r4", name: "Build-Box", online: true },
  { id: "r5", name: "omo CLI on lone-box.local", online: false },
  { id: "r6", name: "Lone-Box", online: false },
]);

test("a relay device is one row with the roster machine it names, whatever its case or label", async () => {
  const machines = JSON.stringify({
    machines: [
      { name: "far-box", state: "connected" },
      { name: "idle-box", state: "disconnected" },
    ],
  });
  const PATH = over("hc").program("omo", `echo '${RELAY}'`);
  const client = reach.client({ OMO_HARNESS_MACHINE: HERE, FAKE_HC_MACHINES: machines, PATH });
  clients.push(client);

  const snapshot = ok(await client.fleet());

  expect(
    snapshot.machines.map((row) => [row.machine, row.freshness, row.error, row.sources]),
  ).toEqual([
    [HERE, "live", undefined, undefined],
    ["far-box", "live", undefined, ["roster", "relay"]],
    ["idle-box", "cached", "relay_only", ["roster", "relay"]],
    ["Lone-Box", "unreachable", "roster:offline", ["relay"]],
  ]);
});

const roster = (state: string) => JSON.stringify({ machines: [{ name: "far-box", state }] });

test("a thread kept under another spelling of a roster machine counts on that machine's row", async () => {
  await savePointer(join(rig.base, "state"), {
    id: Bun.randomUUIDv7(),
    kind: "omo-threads",
    device: "Far-Box",
    harness: "omo",
    name: "kept-there",
    idempotency_key: "k-spelling",
    state: "open",
    last_seen: null,
    thread: "th-4",
  });
  const client = over("hc").client({
    OMO_HARNESS_MACHINE: HERE,
    FAKE_HC_MACHINES: roster("connected"),
  });
  clients.push(client);

  const snapshot = ok(await client.fleet());

  expect(snapshot.machines.map((row) => [row.machine, row.nodes])).toEqual([
    [HERE, 0],
    ["far-box", 1],
  ]);
  expect(snapshot.nodes.map((node) => node.id)).toEqual(["Far-Box/th-4"]);
});

// herdr-core whose roster is the file `file` holds, and unreadable while there is none.
const rosterFrom = (file: string) =>
  over("hc").program(
    "hc",
    [
      `if [ "$1" = machine ]; then [ -e '${file}' ] && cat '${file}' && exit 0; exit 1; fi`,
      `exec '${join(rig.base, "reach-bin", "hc")}' "$@"`,
    ].join("\n"),
  );

test("a device the roster shows disconnected keeps its row with the roster state", async () => {
  const file = join(rig.base, "roster.json");
  writeFileSync(file, roster("connected"));
  const client = caller({ PATH: rosterFrom(file) });
  const before = ok(await client.fleet());

  writeFileSync(file, roster("disconnected"));
  const after = ok(await client.fleet());

  const far = (snapshot: typeof before) =>
    snapshot.machines.find((row) => row.machine === "far-box");
  expect(far(before)).toMatchObject({ freshness: "live" });
  expect(far(after)).toMatchObject({ freshness: "unreachable", error: "roster:disconnected" });
});

test("a device that answered before stays listed when the roster cannot be read", async () => {
  const file = join(rig.base, "roster.json");
  writeFileSync(file, roster("connected"));
  const client = caller({ PATH: rosterFrom(file) });
  ok(await client.fleet());

  const remembered: unknown = JSON.parse(
    readFileSync(join(rig.base, "state", "fleet", "machines.json"), "utf8"),
  );
  rmSync(file);
  const after = ok(await client.fleet());

  expect(remembered).toEqual([
    { machine: "far-box", last_ok_at: expect.any(String), last_seen_state: "connected" },
  ]);
  expect(after.machines.map((row) => [row.machine, row.freshness, row.error])).toEqual([
    [HERE, "live", undefined],
    ["far-box", "unreachable", "roster_unavailable"],
  ]);
});

test("a device known only through a thread-tools pointer keeps a row of its own", async () => {
  await savePointer(join(rig.base, "state"), {
    id: Bun.randomUUIDv7(),
    kind: "omo-threads",
    device: "tools-box",
    harness: "omo",
    name: "kept-there",
    idempotency_key: "k-tools",
    state: "open",
    last_seen: null,
    thread: "th-3",
  });
  const client = over("ssh").client({ OMO_HARNESS_MACHINE: HERE });
  clients.push(client);

  const snapshot = ok(await client.fleet());

  expect(snapshot.machines.map((row) => [row.machine, row.freshness, row.error])).toEqual([
    [HERE, "live", undefined],
    ["tools-box", "cached", "tools_only"],
  ]);
  expect(snapshot.nodes.map((node) => node.id)).toEqual(["tools-box/th-3"]);
});

test("a device row keeps its fleet fields and loses anything else it carries", () => {
  const turn = { turn_id: "t0001", status: "success", started_at: "2026-11-24T00:00:00.000Z" };
  const origin = {
    by: { kind: "process", id: "process:1@far-box", machine: "far-box", secret: "x" },
    root: "far-box/a",
    ancestors: [],
    truncated: false,
    via: "local",
    recorded_at: "2026-11-24T00:00:00.000Z",
  };
  const row = {
    id: "far-box/a",
    machine: "far-box",
    thread: "a",
    name: "a",
    harness: "echo",
    model: "m1",
    cwd: "/w",
    workspace: "/w",
    status: "idle",
    freshness: "live",
    created_at: "2026-11-24T00:00:00.000Z",
    age_s: 5,
    updated_at: "2026-11-24T00:00:00.000Z",
    turns: 1,
    queued: 0,
    cost_usd: 0.1,
    tokens: 10,
    origin,
    root: "far-box/a",
    children: [],
    transport: "local",
    response: "LEAKED-RESPONSE",
    unknown_key: "LEAKED-UNKNOWN",
    last: { ...turn, response: "LEAKED-TURN", items: ["LEAKED-ITEM"], transcript: "LEAKED-T" },
    runner: { live: true, pid: 7, command: "LEAKED-RUNNER" },
  };

  const decoded = decodeLocal("far-box", { machine: "far-box", as_of: "", nodes: [row] });

  expect(decoded.nodes).toHaveLength(1);
  expect(decoded.nodes[0]).toMatchObject({ id: "far-box/a", cost_usd: 0.1, last: turn });
  expect(decoded.nodes[0]?.runner).toEqual({ live: true, pid: 7 });
  expect(JSON.stringify(decoded)).not.toContain("LEAKED");
});
