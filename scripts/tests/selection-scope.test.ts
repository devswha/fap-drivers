import { expect, test } from "bun:test";
import { join } from "node:path";
import { gateCall, reached, startCall } from "./support/call-gate.ts";
import { ok } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";

// Choosing where a call goes is the only part of it every local thread waits on. A call to a
// device thread this machine holds no pointer for writes nothing here, so once it is routed it
// holds no local thread from idle, however long the device takes to answer.

test("a remote read with no local pointer holds no unrelated local thread from idle while it waits", async () => {
  const rig = makeRig();
  const linked = makeReach(rig, "ssh");
  try {
    const far = ok(await linked.there.thread_create({ harness: "echo" })).thread.thread;
    const here = ok(await linked.client().thread_create({ harness: "echo" })).thread.thread;
    const read = await gateCall(
      rig,
      "../link/exec.ts:readOn",
      "thread_read",
      { thread: `far-box/${far}`, wait_ms: 8000 },
      {},
      linked.env,
    );
    const waiting = join(rig.base, "waiting");
    const observer = startCall(
      rig,
      "events",
      { thread: here },
      { ...linked.env, WAIT_WITNESS: waiting },
      ["faults.ts"],
    );

    const first = await Promise.race([
      observer.done.then(() => "idle"),
      reached(waiting).then(() => "waiting"),
    ]);
    const done = await read.release();
    const answered = await observer.done;

    expect(first).toBe("idle");
    expect(answered.out, answered.err).toContain('"idle"');
    expect(done.code, done.err).toBe(0);
  } finally {
    rig.dispose();
  }
}, 60_000);
