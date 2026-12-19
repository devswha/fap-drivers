import { expect, test } from "bun:test";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { waitForFile } from "../src/core/disk/files.ts";
import { ok, quiet, WAIT_MS } from "./support/client.ts";
import { omoClient, standInCall, standInOmo } from "./support/omo-stand-in.ts";
import { makeRig } from "./support/rig.ts";

for (const op of ["interrupt", "model"] as const) {
  test(`confirmed relay ${op} survives unwritable local finalization`, async () => {
    const rig = makeRig();
    if (op === "interrupt") rig.hold();
    const omo = standInOmo(rig, "unused", false, { code: 1 });
    const client = omoClient(rig, omo);
    const { thread } = ok(
      await client
        .device("00000000000040008000000000000002")
        .thread_create({ harness: "omo", prompt: "once" }),
    ).thread;
    const dir = join(
      client.settings.stateDir,
      "threads",
      thread,
      ...(op === "interrupt" ? ["turns", "t0001"] : []),
    );
    const fact = join(rig.base, "confirmed");
    try {
      if (op === "interrupt") expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
      else await quiet(client, thread);
      // omo takes the call (an interrupt runs, a model is set), then the folder its local
      // finalization writes becomes read-only.
      standInCall(
        rig,
        op === "interrupt"
          ? { call: "interrupt", ran: true, keep: true, record: fact, lock: dir }
          : { call: "set_model", ran: false, answer: '{"kind":"ok"}', record: fact, lock: dir },
      );
      const result =
        op === "interrupt"
          ? await client.thread_interrupt({ thread })
          : await client.thread_set_model({ thread, model: "new-model" });
      expect(readFileSync(fact, "utf8")).toContain(
        op === "interrupt" ? "interrupted" : "new-model",
      );
      expect(result).toMatchObject({
        kind: "ok",
        warning: expect.any(String),
        ...(op === "interrupt"
          ? { interrupted: true, turn_id: "t0001" }
          : { thread: { model: "new-model" } }),
      });
    } finally {
      chmodSync(dir, 0o755);
      rig.release();
      await quiet(client, thread);
      rig.dispose();
    }
  }, 30_000);
}
