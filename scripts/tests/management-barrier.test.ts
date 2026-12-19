import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { exitedPid } from "./support/exit-witness.ts";
import { readLock } from "../src/core/process/lock.ts";
import { connect } from "../sdk.ts";
import { pollThread } from "../src/core/calls/follow.ts";
import { quiet, testEnv, ok } from "./support/client.ts";
import { gateCall, reached } from "./support/call-gate.ts";
import { makeRig } from "./support/rig.ts";
import { beforeRelease, snapshot } from "./support/snapshot.ts";

// A keyed rename records its first receipt in the key's entry after the record changed: idle is
// answered only once that entry is written, never while it still says pending.
test("a keyed rename owns its key entry before idle", async () => {
  const rig = makeRig({ detect: true });
  const client = connect({ env: testEnv(rig), home: rig.base });
  try {
    const thread = basename(await rig.thread({ mode: "print" }));
    const call = await gateCall(rig, "receipts/idempotency.ts:remember", "thread_rename", {
      thread,
      name: "renamed once",
      idempotency_key: "rename-key",
    });
    const index = join(client.settings.stateDir, "idempotency");
    const before = beforeRelease(index);
    const seen = await pollThread(client.settings, { thread, until_idle: true }, 0);
    const done = await call.release();
    expect(done.code, done.err).toBe(0);
    if (seen.events.some((e) => e.kind === "idle")) expect(snapshot(index)).toEqual(before);
    expect(seen.events.map((e) => e.kind)).not.toContain("idle");
  } finally {
    rig.dispose();
  }
}, 30_000);
for (const op of ["thread_close", "thread_rename", "thread_interrupt", "withdraw"] as const) {
  test(`${op} owns its last write before idle`, async () => {
    const rig = makeRig({ detect: true });
    if (op === "thread_interrupt") rig.hold();
    const client = connect({ env: testEnv(rig), home: rig.base });
    try {
      let dir = op === "withdraw" ? "" : await rig.thread({ mode: "print" });
      let thread = basename(dir);
      if (op === "thread_interrupt") {
        ok(await client.thread_send({ thread, message: "held" }));
        await reached(rig.held);
      }
      const call =
        op === "withdraw"
          ? await gateCall(
              rig,
              "fsp:rm",
              "thread_create",
              { harness: "echo", idempotency_key: "fail", prompt: "never queued" },
              { FAIL_DELIVER: "1", PAUSE_MATCH: "/threads/", PAUSE_ROOT_REMOVE: "1" },
            )
          : await gateCall(
              rig,
              op === "thread_interrupt"
                ? "disk/files.ts:writeJson"
                : "thread-store/store.ts:saveRecord",
              op,
              { thread, ...(op === "thread_rename" ? { name: "changed" } : {}) },
              op === "thread_interrupt" ? { PAUSE_MATCH: "interrupt.json" } : {},
            );
      if (op === "withdraw") {
        thread = readdirSync(join(client.settings.stateDir, "threads"))[0] ?? "";
        dir = join(client.settings.stateDir, "threads", thread);
      }
      if (op === "thread_interrupt") {
        rig.release();
        await reached(join(dir, "turns/t0001/result.json"));
        // Wait for the runner process, not merely its result.
        const pid = (await readLock(dir))?.pid;
        if (!pid) throw new Error("missing runner");
        await exitedPid(pid);
      }
      const seen = await pollThread(client.settings, { thread, until_idle: true }, 0);
      const done = await call.release();
      if (op === "withdraw") {
        expect(done.err).toContain("injected delivery failure");
        expect(existsSync(dir)).toBe(false);
      } else {
        expect(done.code, done.err).toBe(0);
        expect((await quiet(client, thread)).at(-1)).toBe("idle");
      }
      expect(seen.events.map((e) => e.kind)).not.toContain("idle");
    } finally {
      rig.release();
      rig.dispose();
    }
  }, 30_000);
}
