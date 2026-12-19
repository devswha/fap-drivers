import { expect, test } from "bun:test";
import { join } from "node:path";
import { hostId } from "../src/core/host-id.ts";
import { decodeLocal } from "../src/device/fleet-decode.ts";
import { linkTo } from "../src/link/link.ts";
import { recordOf } from "../src/link/record.ts";
import { ok } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const CLI = join(import.meta.dir, "..");

// The CLI is the real surface a first caller goes through: a child process with its own state
// folder is exactly the two first callers that race on an empty folder.
const callHello = (rig: Rig, state: string, extra: Record<string, string> = {}) => {
  const child = Bun.spawn([process.execPath, "cli.ts", "call", "hello"], {
    cwd: CLI,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: rig.base,
      TMPDIR: process.env["TMPDIR"] ?? "",
      OMO_HARNESS_STATE: state,
      ...extra,
    },
    stdin: new Blob(["{}"]),
    stdout: "pipe",
    stderr: "pipe",
  });
  return new Response(child.stdout).text().then((stdout) => JSON.parse(stdout));
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("two processes started together on an empty state folder print the same host_id", async () => {
  const rig = makeRig();
  try {
    const state = join(rig.base, "state");
    const started = [callHello(rig, state), callHello(rig, state)];
    const [first, second] = await Promise.all(started);
    expect(first["kind"]).toBe("ok");
    expect(second["kind"]).toBe("ok");
    expect(first["host_id"]).toMatch(UUID);
    expect(second["host_id"]).toBe(first["host_id"]);
  } finally {
    rig.dispose();
  }
}, 30_000);

test("a second run, and one with OMO_HARNESS_MACHINE set, answer the same host_id", async () => {
  const rig = makeRig();
  try {
    const state = join(rig.base, "state");
    const first = await callHello(rig, state);
    const second = await callHello(rig, state);
    const renamed = await callHello(rig, state, { OMO_HARNESS_MACHINE: "other-box" });
    expect(second["host_id"]).toBe(first["host_id"]);
    expect(renamed["host_id"]).toBe(first["host_id"]);
  } finally {
    rig.dispose();
  }
}, 30_000);

test("decodeLocal reads the host id a device reported, and leaves it out when it did not", () => {
  const rows = { machine: "peer", as_of: "2026-11-27T00:00:00.000Z", nodes: [], aliases: {} };
  expect(decodeLocal("peer", { ...rows, host_id: "host-a" }).host_id).toBe("host-a");
  expect("host_id" in decodeLocal("peer", rows)).toBe(false);
});

for (const transport of ["ssh", "hc"] as const) {
  test(`${transport}: hello over the reach reports the far host's host_id and learns the record`, async () => {
    const rig = makeRig();
    const reach: Reach = makeReach(rig, transport);
    try {
      const state = reach.client().settings.stateDir;
      const link = linkTo(reach.client().settings, "peer");
      const hello = await link.hello();
      if ("legacy" in hello) throw new Error("expected a handshake");
      expect(hello.host_id).toBe(await hostId(reach.there.settings));
      expect(await recordOf(state, "peer")).toMatchObject({
        host_id: hello.host_id,
        ops: expect.arrayContaining(["thread_read"]),
      });
      await link.close();
    } finally {
      rig.dispose();
    }
  }, 30_000);
}

test("fleet_local and the machine row carry the host id, this machine's and a device's", async () => {
  const rig = makeRig();
  const reach: Reach = makeReach(rig, "ssh");
  try {
    const client = reach.client({ OMO_HARNESS_MACHINE: "here-box" });
    const local = ok(await client.fleet_local());
    expect(local.host_id).toBe(await hostId(client.settings));
    const snapshot = ok(await client.fleet({ machines: "local" }));
    expect(snapshot.machines.find((row) => row.machine === "here-box")?.host_id).toBe(
      local.host_id,
    );
    const far = ok(await client.device("peer").fleet_local());
    expect(far.host_id).toBe(await hostId(reach.there.settings));
  } finally {
    rig.dispose();
  }
}, 30_000);
