import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect } from "../sdk.ts";
import { resolveSettings } from "../src/core/env-secrets/env.ts";
import { deviceKey } from "../src/core/thread-store/origin.ts";
import { ownNames } from "../src/device/machine-drafts.ts";
import { machineIn } from "../src/device/machines.ts";
import { serve } from "../src/faces/http.ts";
import { ok, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A machine whose name is longer than an address carries had, before sisyphuslabs/omo-harness-skill#87, the id its name cut to
// 63 characters; deviceKey (core/thread-store/origin.ts) now ends such a key in a hash. The addresses that
// machine printed then, and the node ids it wrote, carry the cut, which still names the machine.
// The fleet tree's matches are fleet-assembly.test.ts's.

const LONG = `build-${"a".repeat(57)}-east`;
const CUT = LONG.slice(0, 63);

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  await quietAll(here());
  rig.dispose();
});

const here = () => connect({ env: { ...testEnv(rig), FAP_DRIVERS_MACHINE: LONG }, home: rig.base });

test("a thread named by the address a skill from before sisyphuslabs/omo-harness-skill#87 printed for this machine is read here", async () => {
  const client = here();
  const { thread } = ok(await client.thread_create({ harness: "echo", name: "kept" })).thread;

  const read = await client.thread_read({ thread: `${CUT}/${thread}` });

  expect(read).toMatchObject({ kind: "ok", thread: { thread, name: "kept" } });
});

test("the address a skill from before sisyphuslabs/omo-harness-skill#87 printed for a roster machine names that machine", () => {
  const settings = resolveSettings({ env: { FAP_DRIVERS_MACHINE: "desk" } });
  const reach = [{ name: "builder[CLI]", host: LONG, state: "connected" }];

  const machine = machineIn({ self: ownNames(settings, "desk"), reach, relay: "not read" }, CUT);

  expect(machine).toMatchObject({ kind: "device", reach: "builder[CLI]" });
});

test("the HTTP view answers a node asked for under the id a skill from before sisyphuslabs/omo-harness-skill#87 gave its machine", async () => {
  const client = here();
  const { thread } = ok(await client.thread_create({ harness: "echo", name: "kept" })).thread;
  const server = serve(client, { port: 0 });

  try {
    const response = await fetch(`http://127.0.0.1:${server.port}/v1/nodes/${CUT}/${thread}`);

    expect({ status: response.status, node: await response.json() }).toMatchObject({
      status: 200,
      node: { id: `${deviceKey(LONG)}/${thread}`, name: "kept" },
    });
  } finally {
    await server.stop(true);
  }
});
