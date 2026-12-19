import { expect, test } from "bun:test";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { ok } from "./support/client.ts";

for (const labels of [
  ["station", "station"],
  ["OmO Desktop on station.local", "OmO Desktop on station.local"],
  ["Desktop on station.local", "CLI on station.local"],
]) {
  test(`direct and fleet reject both relay identities behind ${labels.join(" and ")}`, async () => {
    const rig = makeRig();
    try {
      const reach = makeReach(rig, "hc");
      const ids = ["dddd0001", "dddd0002"];
      const rows = ids.map((id, i) => ({ id, name: labels[i], online: true }));
      const PATH = reach.program("omo", `printf '%s\n' '${JSON.stringify(rows)}'`);
      const client = reach.client({
        PATH,
        FAKE_HC_MACHINES: JSON.stringify({
          machines: [{ name: "builder[CLI]", host: "station", state: "connected" }],
        }),
      });
      for (const name of new Set([
        ...(labels[0] === labels[1] ? labels.slice(0, 1) : []),
        "STATION.local",
        "station",
      ])) {
        expect(await client.device(name).thread_list()).toMatchObject({
          kind: "error",
          error: {
            code: "ambiguous_target",
            details: { reason: "device_ambiguous", candidates: ids },
          },
        });
        expect(ok(await client.fleet({ machines: [name] })).machines).toContainEqual(
          expect.objectContaining({ freshness: "unreachable", error: "device_ambiguous" }),
        );
      }
      expect(reach.starts().filter((row) => row.kind === "call")).toEqual([]);
      expect(await client.device("builder[CLI]").thread_list()).toMatchObject({ kind: "ok" });
    } finally {
      rig.dispose();
    }
  });
}

for (const duplicated of [false, true])
  test(`an exact relay spelling wins over label host fallback (duplicate=${duplicated})`, async () => {
    const rig = makeRig();
    try {
      const reach = makeReach(rig, "hc");
      const PATH = reach.program(
        "omo",
        `echo '${JSON.stringify(["Station", "Desktop on station.local", ...(duplicated ? ["Desktop on station.local"] : [])].map((name, i) => ({ id: `aaaa000${i + 1}`, name, online: true })))}'`,
      );
      const client = reach.client({
        PATH,
        FAKE_HC_MACHINES: JSON.stringify({
          machines: [{ name: "builder[CLI]", host: "station", state: "connected" }],
        }),
      });
      const { thread } = ok(
        await reach.there.thread_create({ harness: "echo", name: "canary" }),
      ).thread;
      expect(await client.thread_read({ thread: `STATION.local/${thread}` })).toMatchObject({
        kind: "ok",
        thread: { thread, name: "canary" },
      });
      if (duplicated)
        expect(await client.device("Desktop on station.local").thread_list()).toMatchObject({
          kind: "error",
          error: { details: { reason: "device_ambiguous", candidates: ["aaaa0002", "aaaa0003"] } },
        });
      expect(ok(await client.fleet({ machines: ["station"] })).machines).toContainEqual(
        expect.objectContaining({ machine: "builder[CLI]", freshness: "live" }),
      );
    } finally {
      rig.dispose();
    }
  });
