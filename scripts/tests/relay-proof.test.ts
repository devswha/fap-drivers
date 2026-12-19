import { expect, test } from "bun:test";
import { connect } from "../sdk.ts";
import { join } from "node:path";
import { makeRig } from "./support/rig.ts";
import { makeReach } from "./support/reach.ts";
import { toolsWith } from "./support/thread-tools.ts";
import { ok } from "./support/client.ts";
const ID = "00000000000040008000000000000002";
const U = "01a21400-0000-7000-8000-0000000000a1";
const WIRE = JSON.stringify([{ id: ID, name: "station", online: true }]);
// A host the reach could not ask is unavailable, never ambiguous: only one that names other relay
// devices as its own is another machine (device/machine-probe.ts).
for (const [reason, exit, result] of [
  ["ssh: Could not resolve hostname station: Name or service not known", 255, "match"],
  [
    "ssh: Could not resolve hostname jump.invalid: Name or service not known",
    255,
    "device_unavailable",
  ],
  [
    "ssh: Could not resolve hostname station: Temporary failure in name resolution",
    255,
    "device_unavailable",
  ],
  ["Permission denied (publickey)", 255, "device_unavailable"],
  ["missing skill", 1, "device_unavailable"],
] as const)
  test(`pairing evidence: ${reason}`, async () => {
    const rig = makeRig();
    try {
      const reach = makeReach(rig, "ssh");
      reach.program("omo", `echo '${WIRE}'`);
      const PATH = reach.program("ssh", `echo '${reason}' >&2; exit ${exit}`);
      const calls: unknown[] = [];
      const tools = {
        ...toolsWith([]),
        callById: async (args: Readonly<Record<string, unknown>>) => {
          calls.push([args["device"], args["thread"]]);
          return { details: { result: { kind: "ok", thread: U, items: [] } } };
        },
      };
      const client = connect({
        home: rig.base,
        env: { ...reach.env, PATH },
        bins: { omo: join(rig.base, "omo-bin", "omo") },
        tools,
      });
      const read = await client.thread_read({ thread: `station/${U}` });
      if (result === "match") {
        expect(read).toMatchObject({ kind: "ok", address: `${ID}/${U}` });
        expect(calls).toEqual([[ID, U]]);
      } else {
        expect(read).toMatchObject({
          kind: "error",
          error: { code: result, details: { reason: "hello_failed" } },
        });
        expect(calls).toEqual([]);
      }
      // The fleet answers either way, listing that machine through the relay alone.
      expect(ok(await client.fleet({ machines: ["station"] })).machines).toEqual([
        expect.objectContaining({ freshness: "cached", error: "relay_only" }),
      ]);
    } finally {
      rig.dispose();
    }
  });
test("one confirmed reach miss dispatches the same send key to its paired relay once", async () => {
  const rig = makeRig({ detect: true });
  try {
    const reach = makeReach(rig, "hc");
    const PATH = reach.program("omo", `echo '${WIRE}'`);
    const roster = JSON.stringify({
      machines: [{ name: "builder[CLI]", host: "station", state: "connected" }],
    });
    rig.set("FAKE_HC_MACHINES", roster);
    const received: unknown[] = [];
    const tools = {
      ...toolsWith([]),
      callById: async (args: Readonly<Record<string, unknown>>) => {
        received.push([args["op"], args["device"], args["thread"], args["idempotency_key"]]);
        return {
          details: { result: { kind: "ok", thread: U, turn_id: "1", delivery: "started" } },
        };
      },
    };
    const client = connect({
      env: { ...reach.env, PATH, FAKE_HC_MACHINES: roster },
      home: rig.base,
      tools,
    });
    const input = { thread: `station/${U}`, message: "once", idempotency_key: "one" };
    for (let i = 0; i < 2; i++)
      expect(await client.thread_send(input)).toMatchObject({
        kind: "ok",
        address: `${ID}/${U}`,
        turn_id: "1",
        monitor: { target: `${ID}/${U}` },
      });
    expect(received).toEqual([["thread_send", ID, U, "one"]]);
    // The first call on a device with no learned record pays one hello before the send itself;
    // the send crosses the reach once, and the second send with the same key not at all.
    expect(reach.starts().filter((row) => row.kind === "call")).toHaveLength(2);
  } finally {
    rig.dispose();
  }
});

test("a session-only CLI refuses a named interrupt without invoking the interrupt verb", async () => {
  const rig = makeRig();
  try {
    const reach = makeReach(rig, "hc");
    const log = join(rig.base, "verbs");
    const PATH = reach.program(
      "omo",
      `if [ "$1 $2" = 'remote devices' ]; then echo '${WIRE}'; else echo "$1 $2" >> '${log}'; exit 1; fi`,
    );
    const client = reach.client({ PATH });
    expect(await client.thread_interrupt({ thread: `${ID}/${U}`, turn_id: "t0001" })).toMatchObject(
      { kind: "error", error: { code: "unsupported", details: { reason: "session_only" } } },
    );
    const verbs = (await Bun.file(log).exists()) ? await Bun.file(log).text() : "";
    expect(verbs).not.toContain("interrupt");
  } finally {
    rig.dispose();
  }
});
