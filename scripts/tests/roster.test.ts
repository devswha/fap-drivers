import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ok } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const RELAY_DEVICES = join(import.meta.dir, "fixtures", "wire", "relay-devices.json");

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "hc");
});

afterEach(() => {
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

test("install stops at a plain folder where the skill link belongs", async () => {
  mkdirSync(join(rig.base, ".agents", "skills", "omo-harness"), { recursive: true });

  const installed = ok(await reach.client().install());

  expect(installed).toMatchObject({ device: "local", ok: false });
  expect(installed.detail).toStartWith("exit 3: ");
  expect(installed.detail).toContain("exists and is not a link");
});
