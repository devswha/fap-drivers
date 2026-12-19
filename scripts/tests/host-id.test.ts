import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { waitForFile } from "../src/core/disk/files.ts";
import { hostId } from "../src/core/fleet/host-id.ts";
import { decodeLocal } from "../src/device/fleet-decode.ts";
import { linkTo } from "../src/link/link.ts";
import { recordOf } from "../src/link/record.ts";
import { ok, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const CLI = join(import.meta.dir, "..");
const PAUSE = join(import.meta.dir, "support", "pause-at.ts");

type Caller = {
  readonly state: string;
  readonly env?: Record<string, string>;
  /** A gate file: the caller is held at its create of host.json until the file exists. */
  readonly held?: string;
};

// The CLI is the real surface a first caller goes through, a child process with its own view of
// the state folder. A held one preloads pause-at.ts, which stops it at the exclusive create of
// host.json (files.ts createExclusive), after its read found no id, and writes `<gate>.reached`.
const callHello = (rig: Rig, { state, env = {}, held }: Caller) => {
  const pause = held === undefined ? [] : ["--preload", PAUSE];
  const gate =
    held === undefined
      ? {}
      : { PAUSE_AT: "disk/files.ts:createExclusive", PAUSE_MATCH: "host.json", PAUSE_GATE: held };
  const child = Bun.spawn([process.execPath, ...pause, "cli.ts", "call", "hello"], {
    cwd: CLI,
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: rig.base,
      TMPDIR: process.env["TMPDIR"] ?? "",
      FAP_DRIVERS_STATE: state,
      ...gate,
      ...env,
    },
    stdin: new Blob(["{}"]),
    stdout: "pipe",
    stderr: "pipe",
  });
  return new Response(child.stdout).text().then((stdout) => JSON.parse(stdout));
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

test("two first callers, both held at the create after finding the state folder empty, print the one host_id the create let win", async () => {
  const rig = makeRig();
  try {
    const state = join(rig.base, "state");
    const callers = ["first", "second"].map((name) => {
      const gate = join(rig.base, `gate-${name}`);
      return { gate, answer: callHello(rig, { state, held: gate }) };
    });
    // Neither may create before both have read the empty folder: each stands at its create, or
    // answered without ever reaching it.
    const reached = await Promise.all(
      callers.map(({ gate, answer }) =>
        Promise.race([waitForFile(`${gate}.reached`, WAIT_MS), answer.then(() => false)]),
      ),
    );
    for (const { gate } of callers) writeFileSync(gate, "");
    const [first, second] = await Promise.all(callers.map(({ answer }) => answer));

    expect(reached).toEqual([true, true]);
    expect(first["kind"]).toBe("ok");
    expect(second["kind"]).toBe("ok");
    expect(first["host_id"]).toMatch(UUID);
    expect(second["host_id"]).toBe(first["host_id"]);
  } finally {
    rig.dispose();
  }
}, 30_000);

test("a second run, and one with FAP_DRIVERS_MACHINE set, answer the same host_id", async () => {
  const rig = makeRig();
  try {
    const state = join(rig.base, "state");
    const first = await callHello(rig, { state });
    const second = await callHello(rig, { state });
    const renamed = await callHello(rig, { state, env: { FAP_DRIVERS_MACHINE: "other-box" } });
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
    const client = reach.client({ FAP_DRIVERS_MACHINE: "here-box" });
    const local = ok(await client.call("fleet_local", {}));
    const here = await hostId(client.settings);
    expect(local).toMatchObject({ host_id: here });
    const snapshot = ok(await client.fleet({ machines: "local" }));
    expect(snapshot.machines.find((row) => row.machine === "here-box")?.host_id).toBe(here);
    const far = ok(await client.device("peer").call("fleet_local", {}));
    expect(far).toMatchObject({ host_id: await hostId(reach.there.settings) });
  } finally {
    rig.dispose();
  }
}, 30_000);
