import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import { readFileSync } from "node:fs";
import { now } from "../src/core/disk/files.ts";
import { takeGeneration } from "../src/core/process/lock.ts";
import { testEnv, quiet } from "./support/client.ts";
import { reached, startCall } from "./support/call-gate.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { connect } from "../sdk.ts";

test("SDK writers own the thread or caller record at each filesystem mutation", async () => {
  const rig = makeRig({ detect: true });
  const linked = makeReach(rig, "ssh");
  const log = join(rig.base, "audit");
  const call = async (op: string, p: object, extra: Record<string, string> = {}, fail = false) => {
    const { code, out, err } = await startCall(
      rig,
      op,
      p,
      { ...testEnv(rig), ...extra, WRITE_AUDIT: log },
      ["enrolment.ts", "faults.ts"],
    ).done;
    if (fail) {
      expect(err).toContain("injected delivery failure");
      return;
    }
    expect(code, err).toBe(0);
    if (op !== "runner") expect(out).toContain('"kind":"ok"');
  };
  try {
    await call("thread_create", { harness: "echo", name: "local" });
    await call(
      "thread_create",
      { harness: "echo", name: "withdraw", idempotency_key: "withdraw", prompt: "never queued" },
      { FAIL_DELIVER: "1" },
      true,
    );
    await call("thread_rename", { thread: "local", name: "renamed" });
    await call("thread_close", { thread: "renamed" });
    rig.hold();
    const dir = await rig.thread({ mode: "rpc" });
    const thread = basename(dir);
    await call("thread_send", { thread, message: "hello", idempotency_key: "audit-send" });
    await reached(rig.held);
    await call("thread_send", { thread, message: "steer", delivery: "steer" });
    await call("thread_interrupt", { thread });
    rig.release();
    await quiet(connect({ env: testEnv(rig), home: rig.base }), thread);
    const seat = await rig.thread({ mode: "print" });
    await takeGeneration(seat, 1, { at: now(), launcher: process.pid });
    await call("runner", { thread: seat, generation: 1 });
    await call(
      "thread_create",
      { harness: "echo", name: "remote" },
      { ...linked.env, CALL_DEVICE: "far-box" },
    );
    await call("thread_list", {}, linked.env);
    await call(
      "thread_create",
      { harness: "echo", name: "second" },
      { ...linked.env, CALL_DEVICE: "far-box" },
    );
    await call("thread_list", {}, linked.env);
    const writes = readFileSync(log, "utf8").trim().split("\n");
    for (const surface of [
      "thread.json",
      "steer.json",
      "interrupt.json",
      "seat.json",
      "lineage/",
      "remotes/",
      "idempotency/",
      "events.ndjson",
      "result.json",
      "rpc/",
    ])
      expect(
        writes.some((w) => w.includes(surface)),
        surface,
      ).toBe(true);
    // The test process logs its own fixture writes too; the product children are judged.
    expect(
      writes.filter((w) => w.startsWith("OUT") && !w.startsWith(`OUT ${process.pid} `)),
    ).toEqual([]);
  } finally {
    rig.release();
    rig.dispose();
  }
}, 60_000);
