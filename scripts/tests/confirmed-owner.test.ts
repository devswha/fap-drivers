import { expect, test } from "bun:test";
import { makeRig } from "./support/rig.ts";
import { makeReach } from "./support/reach.ts";
import { ok, quietAll } from "./support/client.ts";
for (const mismatch of ["thread", "turn"])
  test(`narrow authorization cannot substitute a confirmed ${mismatch}`, async () => {
    const rig = makeRig({ detect: true });
    const reach = makeReach(rig, "hc");
    try {
      const title = Bun.randomUUIDv7();
      const owner = ok(await reach.there.thread_create({ harness: "echo", name: title })).thread
        .thread;
      const other = ok(await reach.there.thread_create({ harness: "echo" })).thread.thread;
      const far = reach.client().device("peer");
      const input = { thread: title, message: "once", idempotency_key: "original" };
      const original = ok(await far.thread_send({ ...input, all_scope: true }));
      await quietAll(reach.there);
      const thread = mismatch === "thread" ? other : owner;
      const address = original.address.replace(owner, thread);
      const turn_id = mismatch === "turn" ? "t0002" : "t0001";
      const fixture = {
        kind: "ok",
        key: "original",
        thread,
        receipt: { ...original, thread, address, turn_id },
      };
      const PATH = reach.program(
        "hc",
        `if [ "$1" = machine ]; then echo '{"machines":[]}'; else printf '%s' '${JSON.stringify(fixture).replaceAll("'", "'\\''")}'; fi`,
      );
      const checked = await reach.client({ PATH }).device("peer").thread_send(input);
      expect(checked).toMatchObject({
        kind: "error",
        error: { details: { reason: "delivery_unknown" } },
      });
      expect(await far.thread_send(input)).toMatchObject({
        kind: "ok",
        thread: owner,
        turn_id: "t0001",
      });
      expect(ok(await reach.there.thread_read({ thread: owner })).thread.turns).toBe(1);
      expect(ok(await reach.there.thread_read({ thread: other })).thread.turns).toBe(0);
    } finally {
      await quietAll(reach.there);
      rig.dispose();
    }
  });
