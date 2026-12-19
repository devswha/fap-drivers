import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import { connect } from "../sdk.ts";
import { pollThread } from "../src/core/calls/follow.ts";
import { gateCall, caller, reached } from "./support/call-gate.ts";
import { ok, quiet, testEnv } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";
test("first steer answer stays pending when settlement precedes only the late read", async () => {
  const rig = makeRig();
  rig.hold();
  const dir = await rig.thread({ mode: "rpc" });
  const thread = basename(dir);
  const client = connect({ env: testEnv(rig), home: rig.base });
  try {
    ok(await client.thread_send({ thread, message: "first" }));
    await reached(rig.held);
    const args = { thread, message: "late", idempotency_key: "late", delivery: "steer" } as const;
    const call = await gateCall(rig, "receipts/receipts.ts:steerAnswer", "thread_send", args, {
      EXPIRED_DEADLINE: "1",
    });
    await reached(join(dir, "turns/t0002/receipt.json"));
    const first = await call.release();
    const replay = ok(await client.thread_send(args));
    rig.release();
    await quiet(client, thread);
    expect(first.out).toContain('"status":"pending"');
    expect(replay).toMatchObject({ delivery: "steer", turn_id: "t0001" });
  } finally {
    rig.release();
    rig.dispose();
  }
}, 30_000);
test("an exited unreaped writer cannot hold idle", async () => {
  const rig = makeRig();
  const dir = await rig.thread({ mode: "print" });
  const env = testEnv(rig);
  const client = connect({ env, home: rig.base });
  const dead = join(rig.base, "zombie");
  const script = `import os,sys,signal
pid=os.fork()
if pid==0: os.execv(sys.argv[2],sys.argv[2:])
try:
 signal.alarm(25)
 os.waitid(os.P_PID,pid,os.WEXITED|os.WNOWAIT)
 open(sys.argv[1],'w').close()
 sys.stdin.buffer.read(1)
finally: os.waitpid(pid,0)`;
  const parent = Bun.spawn(
    [
      "python3",
      "-c",
      script,
      dead,
      process.execPath,
      caller,
      rig.base,
      "exit-writer",
      JSON.stringify({ thread: dir }),
    ],
    { env, stdin: "pipe", stdout: "ignore", stderr: "inherit" },
  );
  try {
    await reached(dead);
    const seen = await pollThread(client.settings, { thread: basename(dir), until_idle: true }, 0);
    expect(seen.events.at(-1)?.kind).toBe("idle");
  } finally {
    await parent.stdin.end();
    await parent.exited;
    rig.dispose();
  }
}, 30_000);
