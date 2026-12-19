import { test, expect } from "bun:test";
import { join } from "node:path";
import { makeRig } from "./support/rig.ts";
import { clientFor, ok, testEnv } from "./support/client.ts";
import { pollThread } from "../src/core/calls/follow.ts";
import { beforeRelease, snapshot } from "./support/snapshot.ts";
import { gateCall } from "./support/call-gate.ts";

test("the audit rejects callback, escaped handle, wrong-thread and unowned key writes", async () => {
  const rig = makeRig();
  try {
    const log = join(rig.base, "audit");
    const proc = Bun.spawn(
      [
        process.execPath,
        "--preload",
        join(import.meta.dir, "support/enrolment.ts"),
        join(import.meta.dir, "support/audit-control.ts"),
      ],
      { env: { ...testEnv(rig), WRITE_AUDIT: log }, stderr: "pipe" },
    );
    expect(await proc.exited, await new Response(proc.stderr).text()).toBe(0);
    const out = (await Bun.file(log).text()).split("\n").filter((row) => row.startsWith("OUT"));
    const paths = [
      "callback",
      "escaped-handle",
      "wrong-thread",
      "key.json",
      "child-write",
      "cp-exec-sync",
      "cp-spawn-sync",
      "cp-spawn",
      "cp-exec-file-sync",
      "cp-fork",
      "bun-spawn-sync",
      "cp-bun-fd3",
      "cp-stream",
    ];
    expect(paths.filter((name) => !out.some((row) => row.endsWith(`/${name}`)))).toEqual([]);
  } finally {
    rig.dispose();
  }
});

test("a keyed create replay cannot touch the key index after idle", async () => {
  const rig = makeRig();
  try {
    const client = clientFor(rig);
    const params = { harness: "echo", name: "keyed", idempotency_key: "original" };
    const thread = ok(await client.thread_create(params)).thread.thread;
    const replay = await gateCall(rig, "receipts/idempotency.ts:claimKey", "thread_create", params);
    const observation = await pollThread(client.settings, { thread, until_idle: true }, 0);
    const index = join(client.settings.stateDir, "idempotency");
    const before = beforeRelease(index);
    const done = await replay.release();
    expect(done.out, done.err).toContain(thread);
    if (observation.events.some((e) => e.kind === "idle")) expect(snapshot(index)).toEqual(before);
  } finally {
    rig.dispose();
  }
});
