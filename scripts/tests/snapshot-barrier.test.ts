import { expect, test } from "bun:test";
import { basename } from "node:path";
import { snapshot, beforeRelease } from "./support/snapshot.ts";
import { connect } from "../sdk.ts";
import { quiet, testEnv } from "./support/client.ts";
import { gateCall, reached, startCall } from "./support/call-gate.ts";
import { armBunGate } from "./support/bun-gate.ts";
import { makeRig } from "./support/rig.ts";

// The reader sampled the turns before the send; the sender has returned and is gone, and its
// detached runner has not registered as a writer yet. Only the ledger sequence the send moved
// tells the reader its snapshot is stale.
test("idle is never answered from turns sampled before a send whose runner is not registered", async () => {
  const rig = makeRig({ detect: true });
  const gate = armBunGate(rig.base);
  const env = testEnv(rig);
  const client = connect({ env, home: rig.base });
  const dir = await rig.thread({ mode: "print" }),
    thread = basename(dir);
  try {
    const reader = await gateCall(rig, "process/writers.ts:otherWriters", "poll", { thread });
    const params = { thread, message: "held before registration" };
    const sent = await startCall(rig, "thread_send", params, {
      ...env,
      PATH: gate.path(env["PATH"] ?? ""),
    }).done;
    expect(sent.code, sent.err).toBe(0);
    await reached(gate.reached);
    const before = beforeRelease(dir);
    const seen = await reader.release();
    gate.open();
    await quiet(client, thread);
    expect(seen.code, seen.err).toBe(0);
    if (seen.out.includes('"idle"')) expect(snapshot(dir)).toEqual(before);
    expect(seen.out).not.toContain('"idle"');
  } finally {
    gate.open();
    rig.dispose();
  }
}, 30_000);
test("a reader overtaken before registration performs no write after idle", async () => {
  const rig = makeRig({ detect: true });
  const dir = await rig.thread({ mode: "print" }),
    thread = basename(dir);
  const client = connect({ env: testEnv(rig), home: rig.base });
  try {
    await rig.queue(dir, "once");
    const reader = await gateCall(rig, "process/writers.ts:asWriter", "events", { thread });
    expect((await quiet(client, thread)).at(-1)).toBe("idle");
    const before = beforeRelease(dir);
    const done = await reader.release();
    expect(done.out).toContain('"idle"');
    expect(snapshot(dir)).toEqual(before);
  } finally {
    rig.dispose();
  }
}, 30_000);
