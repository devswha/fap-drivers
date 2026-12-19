import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { closeLinks } from "../src/link/select.ts";
import { ok } from "./support/client.ts";
import { standInCommand, writeLinks } from "./support/old-skill.ts";
import { CHOOSING, makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const RELAY_DEVICES = join(import.meta.dir, "fixtures", "wire", "relay-devices.json");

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

const MACHINES = JSON.stringify({
  machines: [
    { name: "build-box", state: "connected" },
    { name: "idle-box", state: "disconnected" },
  ],
});

test("devices merges the reach roster with the relay roster by name", async () => {
  const PATH = reach.program("omo", `cat '${RELAY_DEVICES}'`);

  const listed = ok(await reach.client({ PATH, FAKE_HC_MACHINES: MACHINES }).devices());

  const relayIds = (name: string) =>
    listed.devices.find((device) => device.name === name)?.relay.map((row) => row.id.slice(-1));
  expect(listed.transport).toBe("hc");
  expect(listed.devices.map((device) => [device.name, device.state, device.local])).toEqual([
    ["local", "connected", true],
    ["build-box", "connected", false],
    ["idle-box", "disconnected", false],
    ["host", "online", false],
  ]);
  expect([relayIds("local"), relayIds("build-box"), relayIds("idle-box")]).toEqual([
    ["1"],
    ["2", "4"],
    [],
  ]);
  expect(listed).not.toHaveProperty("relay_error");
});

test("a failing relay is reported beside the reach roster, not thrown", async () => {
  const PATH = reach.program("omo", "echo 'not signed in' >&2; exit 1");

  const listed = ok(await reach.client({ PATH, FAKE_HC_MACHINES: MACHINES }).devices());

  expect(listed.devices.map((device) => device.name)).toEqual(["local", "build-box", "idle-box"]);
  expect(listed.relay_error).toContain("not signed in");
});

test("devices says the route this caller took to each machine, and that one's skill has no link serve", async () => {
  const machines = JSON.stringify({
    machines: [
      { name: "far-box", state: "connected" },
      { name: "old-box", state: "connected" },
      { name: "idle-box", state: "disconnected" },
    ],
  });
  // far-box's configured pipe reaches the far home's `link serve`; old-box's answers as a skill
  // from before it does (usage on stderr, exit code 2), so its calls fall back to the per-call route.
  writeLinks(rig.base, {
    "far-box": standInCommand(rig.base),
    "old-box": ["sh", "-c", "echo 'usage: cli.ts call <op>' >&2; exit 2"],
  });
  const client = reach.client({ ...CHOOSING, FAKE_HC_MACHINES: machines });
  for (const device of ["far-box", "old-box"]) ok(await client.device(device).thread_list({}));

  const listed = ok(await client.devices());

  expect(listed.devices.map((device) => [device.name, device.route])).toEqual([
    ["local", undefined],
    ["far-box", { kind: "pipe", via: "command", at: expect.any(String) }],
    ["old-box", { kind: "exec", via: "command", reason: "old_skill", at: expect.any(String) }],
    ["idle-box", undefined],
  ]);
});

test("install stops at a plain folder where the skill link belongs", async () => {
  mkdirSync(join(rig.base, ".agents", "skills", "fap-drivers"), { recursive: true });

  const installed = ok(await reach.client().install());

  expect(installed).toMatchObject({ device: "local", ok: false });
  expect(installed.detail).toStartWith("exit 3: ");
  expect(installed.detail).toContain("exists and is not a link");
});
