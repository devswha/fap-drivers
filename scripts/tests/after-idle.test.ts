import { expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { pollThread } from "../src/core/calls/follow.ts";
import { gateCall, reached, startCall } from "./support/call-gate.ts";
import { clientFor, ok, quiet } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";

// Round-9 schedules under the post-idle detector (idle-detector.ts): each test only builds the
// interleaving; whether a call that was under way wrote after an idle answer is the detector's
// verdict, which fails the test at dispose with its AFTER-IDLE lines.

test("a keyed rename parked before its key entry writes nothing after idle", async () => {
  const rig = makeRig({ detect: true });
  try {
    const client = clientFor(rig);
    const thread = basename(await rig.thread({ mode: "print" }));
    const call = await gateCall(rig, "receipts/idempotency.ts:remember", "thread_rename", {
      thread,
      name: "renamed once",
      idempotency_key: "rename-key",
    });
    await pollThread(client.settings, { thread, until_idle: true }, 0);
    const done = await call.release();
    expect(done.code, done.err).toBe(0);
  } finally {
    rig.dispose();
  }
}, 30_000);

for (const pointer of [true, false]) {
  test(`a device rename ${pointer ? "with" : "without"} a pointer stores its answer before idle`, async () => {
    const rig = makeRig({ detect: true });
    const linked = makeReach(rig, "ssh");
    try {
      const maker = pointer ? linked.client().device("far-box") : linked.there;
      const thread = ok(await maker.thread_create({ harness: "echo", name: "there" })).thread
        .thread;
      const address = `far-box/${thread}`;
      const call = await gateCall(
        rig,
        "receipts/receipt-index.ts:indexReceipt",
        "thread_rename",
        { thread: address, name: "moved", idempotency_key: "device-rename" },
        {},
        linked.env,
      );
      const waiting = join(rig.base, "waiting");
      const observer = startCall(
        rig,
        "events",
        { thread: address },
        { ...linked.env, WAIT_WITNESS: waiting },
        ["faults.ts"],
      );
      await Promise.race([observer.done, reached(waiting)]);
      const done = await call.release();
      expect(done.code, done.err).toBe(0);
      expect((await observer.done).out).toContain('"idle"');
    } finally {
      rig.dispose();
    }
  }, 60_000);
}

for (const reuse of [false, true]) {
  test(`a keyed send whose sender died before indexing replays its turn after a rename${reuse ? " and the name's reuse" : ""}`, async () => {
    const rig = makeRig({ detect: true });
    try {
      const client = clientFor(rig);
      const a = ok(await client.thread_create({ harness: "echo", name: "one" })).thread.thread;
      const b = ok(await client.thread_create({ harness: "echo", name: "two" })).thread.thread;
      const params = { thread: "one", message: "first only", idempotency_key: "send-key" };
      const sender = await gateCall(rig, "receipts/idempotency.ts:remember", "thread_send", params);
      sender.proc.kill("SIGKILL");
      await sender.done;
      await quiet(client, a);
      ok(await client.thread_rename({ thread: a, name: "moved" }));
      if (reuse) ok(await client.thread_rename({ thread: b, name: "one" }));

      const again = await client.thread_send(params);
      await Promise.all([quiet(client, a), quiet(client, b)]);

      expect(again).toMatchObject({ kind: "ok", thread: a, turn_id: "t0001" });
      const turnsOfB = readdirSync(join(client.settings.stateDir, "threads", b, "turns"));
      expect(turnsOfB).toEqual([]);
    } finally {
      rig.dispose();
    }
  }, 60_000);
}
