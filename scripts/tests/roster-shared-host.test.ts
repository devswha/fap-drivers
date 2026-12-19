import { afterEach, beforeEach, expect, test } from "bun:test";
import { Refusal } from "../src/core/primitives/result.ts";
import { machineIn, type Sources } from "../src/device/machines.ts";
import { devicesFrom, type RosterRow } from "../src/device/roster.ts";
import { closeLinks } from "../src/link/select.ts";
import { ok } from "./support/client.ts";
import { standInCommand, writeLinks } from "./support/old-skill.ts";
import { CHOOSING, makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// Machines made from one template often report one host name: the roster name is the machine,
// the host only an alias spelling, and only while one row carries it (sisyphuslabs/omo-harness-skill#88).

const SHARED = "pool-template-host";
const ROWS: RosterRow[] = [
  { name: "box-1", state: "connected", host: SHARED },
  { name: "box-2", state: "connected", host: SHARED },
  { name: "box-3", state: "connected", host: SHARED },
  { name: "other-box", state: "connected", host: "other-host" },
];

const sources = (self = "desk", relay: Sources["relay"] = { rows: [] }): Sources => ({
  self: { names: [self], hosts: [self], printed: self },
  reach: ROWS,
  relay,
  transport: true,
});

const refusalOf = (name: string, from = sources()) => {
  try {
    return machineIn(from, name).name;
  } catch (error) {
    if (error instanceof Refusal) return error.body.code;
    throw error;
  }
};

let rig: Rig;
let reach: Reach;
beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "hc");
});
afterEach(async () => {
  await closeLinks();
  rig.dispose();
});

test("each roster name that shares a host reaches its own machine, and devices() lists every one", async () => {
  const client = reach.client({ FAKE_HC_MACHINES: JSON.stringify({ machines: ROWS }) });

  const answered = [];
  for (const name of ["box-1", "box-2", "box-3", "other-box"])
    answered.push(ok(await client.device(name).harnesses()).device);
  const listed = ok(await client.devices()).devices.map((device) => device.name);

  expect({ answered, listed }).toEqual({
    answered: ["box-1", "box-2", "box-3", "other-box"],
    listed: ["local", "box-1", "box-2", "box-3", "other-box"],
  });
});

test("fleet() reads every roster machine that shares a host", async () => {
  const client = reach.client({
    FAP_DRIVERS_MACHINE: "desk",
    FAKE_HC_MACHINES: JSON.stringify({ machines: ROWS }),
  });

  const snapshot = ok(await client.fleet());

  expect(snapshot.machines.map((row) => [row.machine, row.freshness])).toEqual([
    ["desk", "live"],
    ["box-1", "live"],
    ["box-2", "live"],
    ["box-3", "live"],
    ["other-box", "live"],
  ]);
});

test("a links.json entry for one of the machines sharing a host carries that machine's calls alone", async () => {
  writeLinks(rig.base, { "box-2": standInCommand(rig.base) });
  const client = reach.client({
    ...CHOOSING,
    FAKE_HC_MACHINES: JSON.stringify({ machines: ROWS }),
  });
  for (const name of ["box-1", "box-2"]) ok(await client.device(name).thread_list({}));

  const routes = ok(await client.devices()).devices.map((device) => [device.name, device.route]);

  expect(routes.slice(1, 3)).toEqual([
    ["box-1", { kind: "exec", via: "hc", at: expect.any(String) }],
    ["box-2", { kind: "pipe", via: "command", at: expect.any(String) }],
  ]);
});

test("a host is an alias only while one roster row carries it", () => {
  expect([refusalOf("other-host"), refusalOf(SHARED)]).toEqual(["other-box", "ambiguous_target"]);
});

test("rows sharing this machine's host name are not this machine", () => {
  const from = sources(SHARED);

  expect(["box-1", "box-2", SHARED].map((name) => machineIn(from, name).kind)).toEqual([
    "device",
    "device",
    "here",
  ]);
});

test("a relay label naming a shared host joins none of the machines that share it", () => {
  const label = { id: "00000000000040008000000000000009", online: true, self: false };
  const relay = { rows: [{ ...label, name: `omo on ${SHARED}` }] };

  const listed = devicesFrom("hc", ROWS, relay).devices.map((device) => [
    device.name,
    device.relay.length,
  ]);
  const owner = machineIn(sources("desk", relay), label.id);

  expect({ listed, owner: owner.names.has("box-1") || owner.names.has("box-2") }).toEqual({
    listed: [
      ["local", 0],
      ["box-1", 0],
      ["box-2", 0],
      ["box-3", 0],
      ["other-box", 0],
      [`omo on ${SHARED}`, 1],
    ],
    owner: false,
  });
});
