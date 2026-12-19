import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type DeviceClient, type HarnessRow } from "../sdk.ts";
import { kit } from "../src/driver/kit.ts";
import { ok } from "./support/client.ts";
import { driver as echo } from "./support/echo-driver.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const FAKE_OMO = join(import.meta.dir, "support", "fake-omo.ts");
// A device of the recorded relay roster that is not this machine's own.
const DEVICE = "00000000000040008000000000000002";

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "ssh");
});

afterEach(() => {
  rig.dispose();
});

const rowsOf = async (on: Pick<DeviceClient, "harnesses">) => {
  const { harnesses } = ok(await on.harnesses());
  return (id: string): HarnessRow | undefined => harnesses.find((row) => row.id === id);
};

// The relay is answered by the fake omo, whose roster a file beside its record can mark offline.
const relayed = () => connect({ env: reach.env, home: rig.base, bins: { omo: FAKE_OMO } });

test("harnesses on this machine names each binary found here, its version, and a local route", async () => {
  const PATH = reach.program("agy", "echo 'agy 9.9.9'");

  const row = await rowsOf(reach.client({ PATH }));

  expect(row("agy")).toMatchObject({
    binary: join(rig.base, "agy-bin", "agy"),
    version: "agy 9.9.9",
    available: true,
    route: "local",
  });
  expect(row("unlocated")).toMatchObject({
    binary: null,
    version: null,
    available: false,
    route: "local",
  });
});

test("harnesses on a device answers for that machine, by the reach", async () => {
  const PATH = reach.program("agy", "echo 'agy 9.9.9'");

  const listed = ok(await reach.client({ PATH }).device("far-box").harnesses());

  const row = (id: string) => listed.harnesses.find((each) => each.id === id);
  expect(listed.device).toBe("far-box");
  expect(row("agy")).toMatchObject({
    binary: join(rig.base, "agy-bin", "agy"),
    version: "agy 9.9.9",
    available: true,
    route: "reach",
  });
  expect(row("unlocated")).toMatchObject({ binary: null, available: false, route: "reach" });
  expect(listed).not.toHaveProperty("reach_error");
});

test("a device on an older skill version, which names no binary, is read with none", async () => {
  const older = {
    id: "echo",
    label: "Echo",
    capabilities: echo(kit).capabilities,
    available: true,
  };
  const answer = JSON.stringify({ kind: "ok", harnesses: [older], rejected: [] });

  const listed = ok(
    await reach.client({ FAKE_REACH_OUTPUT: answer }).device("far-box").harnesses(),
  );

  expect(listed.harnesses.find((row) => row.id === "echo")).toEqual({
    ...older,
    origin: "builtin",
    binary: null,
    version: null,
    route: "reach",
  });
});

test("harnesses on a machine that does not answer lists the relay harnesses and says why", async () => {
  const listed = ok(await reach.client({ FAKE_REACH_FAIL: "255" }).device("nope").harnesses());

  expect(listed.reach_error).toMatchObject({ code: "device_unavailable" });
  expect(listed.harnesses.map((row) => `${row.id} by ${row.route}`).sort()).toEqual([
    "omo by relay",
    "relayed by relay",
  ]);
});

test("omo is listed by relay with the local CLI, available while this machine is online there", async () => {
  const row = await rowsOf(relayed());

  expect(row("omo")).toMatchObject({ route: "relay", binary: FAKE_OMO, available: true });
});

test("omo on a device is available only while the relay lists that device online", async () => {
  const far = relayed().device(DEVICE);

  const online = await rowsOf(far);
  writeFileSync(join(rig.base, "fake-relay-offline"), DEVICE);
  const offline = await rowsOf(far);

  expect(online("omo")).toMatchObject({ route: "relay", available: true });
  expect(offline("omo")).toMatchObject({ route: "relay", available: false });
  expect(online("echo")).toBeUndefined();
});

test("the printed self relay label reports local harnesses, not a guessed SSH host", async () => {
  const listed = ok(await relayed().device("OmO Desktop on host").harnesses());

  expect(listed.harnesses.find((row) => row.id === "omo")).toMatchObject({
    route: "relay",
    available: true,
  });
  expect(listed.harnesses.filter((row) => row.route === "reach")).toEqual([]);
  expect(listed.reach_error).toBeUndefined();
  expect(listed.harnesses.find((row) => row.id === "echo")).toMatchObject({ route: "local" });
});

test("a binary whose --version exits non-zero reports version null even when it prints stdout", async () => {
  const PATH = reach.program("agy", "echo 'usage error'; exit 2");

  const row = await rowsOf(reach.client({ PATH }));

  expect(row("agy")).toMatchObject({
    binary: join(rig.base, "agy-bin", "agy"),
    version: null,
    available: true,
    route: "local",
  });
});

test("omo is not available when the relay roster cannot be read, and the answer says why", async () => {
  const listed = ok(await reach.client().harnesses());

  expect(listed.harnesses.find((row) => row.id === "omo")).toMatchObject({ available: false });
  expect(listed.relay_error).toBeString();
});
