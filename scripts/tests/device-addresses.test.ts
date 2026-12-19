import { expect, test } from "bun:test";
import { ok } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";

for (const transport of ["hc", "ssh"] as const) {
  test(`${transport}: a bound client's bare prefix is not a qualified prefix`, async () => {
    const rig = makeRig({ detect: true });
    try {
      const reach = makeReach(rig, transport);
      const client = reach.client();
      const thread = ok(await reach.there.thread_create({ harness: "echo", name: "worker" })).thread
        .thread;
      for (const suffix of [thread.slice(0, 12), "worker"]) {
        const before = reach.starts();
        expect(await client.thread_read({ thread: `far-box/${suffix}` })).toMatchObject({
          kind: "error",
          error: { code: "not_found", details: { reason: "not_a_whole_id" } },
        });
        expect(reach.starts()).toEqual(before);
      }
      expect(
        ok(await client.device("far-box").thread_read({ thread: thread.slice(0, 12) })).thread,
      ).toMatchObject({ thread });
      expect(ok(await client.thread_read({ thread: `far-box/${thread}` })).thread).toMatchObject({
        thread,
      });
      const near = ok(await client.thread_create({ harness: "echo", name: "near" })).thread.thread;
      expect(
        ok(await client.device("far-box").thread_read({ thread: `local/${near}` })).thread,
      ).toMatchObject({ thread: near });
    } finally {
      rig.dispose();
    }
  });
}
