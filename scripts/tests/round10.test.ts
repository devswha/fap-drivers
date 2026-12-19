import { expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { connect } from "../sdk.ts";
import { readRecord, saveRecord, threadPath } from "../src/core/thread-store/store.ts";
import { gateCall, reached, startCall } from "./support/call-gate.ts";
import { clientFor, ok, quiet, testEnv } from "./support/client.ts";
import { afterIdle } from "./support/idle-detector.ts";
import { noProcfs } from "./support/ps-gate.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";

// A call started with PAUSE_AT armed that is not waited for: it may block on another call first.
const parked = (
  rig: ReturnType<typeof makeRig>,
  at: string,
  op: string,
  params: object,
  env: Record<string, string>,
) => {
  const gate = join(rig.base, Bun.randomUUIDv7());
  const call = startCall(rig, op, params, { ...env, PAUSE_AT: at, PAUSE_GATE: gate }, [
    "faults.ts",
    "pause-at.ts",
  ]);
  return { ...call, reached: `${gate}.reached`, release: () => writeFileSync(gate, "") };
};

// Two device renames on one key: the first holds the request lock and is refused; the second,
// waiting on that lock, then routes and dispatches itself. All of it is one operation, so a
// caller's idle never falls between its lookup of the first's entry and its own store and unlock.
test("a same-key device rename that takes over a refused first holds one operation throughout", async () => {
  const rig = makeRig({ detect: true });
  const linked = makeReach(rig, "ssh");
  try {
    const far = linked.client().device("far-box");
    const thread = ok(await far.thread_create({ harness: "echo", name: "there" })).thread.thread;
    ok(await linked.there.thread_create({ harness: "echo", name: "taken" }));
    const address = `far-box/${thread}`;
    const params = { thread: address, name: "taken", idempotency_key: "same-key" };
    const first = await gateCall(
      rig,
      "../link/exec.ts:callOn",
      "thread_rename",
      params,
      {},
      linked.env,
    );
    const lockWait = join(rig.base, "lock-wait");
    const second = parked(rig, "../device/selection.ts:selectThread", "thread_rename", params, {
      ...linked.env,
      WAIT_WITNESS: lockWait,
    });
    await reached(lockWait);
    await first.release();
    await Promise.race([second.done, reached(second.reached)]);
    const waiting = join(rig.base, "waiting");
    const observer = startCall(
      rig,
      "events",
      { thread: address },
      { ...linked.env, WAIT_WITNESS: waiting },
      ["faults.ts"],
    );
    const seen = await Promise.race([
      observer.done.then(() => "idle"),
      reached(waiting).then(() => "waiting"),
    ]);
    second.release();
    await second.done;
    await observer.done;
    expect(seen).toBe("waiting");
  } finally {
    rig.dispose();
  }
}, 60_000);

// A retry on a host without the process table cannot tell whether the sender holding its key
// lives: it waits for that sender rather than taking the key and sending the message again.
test("a retry that cannot identify the live sender of its key waits instead of sending again", async () => {
  const rig = makeRig({ detect: true });
  const dir = await rig.thread({ mode: "print" });
  const thread = basename(dir);
  try {
    const params = { thread, message: "once", idempotency_key: "only-once" };
    const sender = await gateCall(rig, "thread-store/turns.ts:openTurn", "thread_send", params);
    const waiting = join(rig.base, "waiting");
    const env = { ...testEnv(rig), ...noProcfs(rig.base), WAIT_WITNESS: waiting };
    const retry = startCall(rig, "thread_send", params, env, ["faults.ts"]);
    await Promise.race([retry.done, reached(waiting)]);
    expect((await sender.release()).code).toBe(0);
    expect((await retry.done).code).toBe(0);
    await quiet(clientFor(rig), thread);
    expect(readdirSync(join(dir, "turns"))).toEqual(["t0001"]);
  } finally {
    rig.dispose();
  }
}, 60_000);

// A key already used names its original thread, but the caller's workspace scope still applies to
// it: without all_scope a thread of another workspace is refused by scope, as main answers.
test("a used key's thread in another workspace is refused by scope without all_scope", async () => {
  const rig = makeRig();
  try {
    const client = clientFor(rig);
    const thread = ok(await client.thread_create({ harness: "echo", name: "mine" })).thread.thread;
    const params = { thread, message: "here", idempotency_key: "scoped" };
    ok(await client.thread_send(params));
    await quiet(client, thread);
    const elsewhere = join(rig.base, "elsewhere");
    mkdirSync(elsewhere);
    const env = { ...testEnv(rig), FAP_DRIVERS_WORKSPACE: elsewhere };

    const again = await connect({ env, home: rig.base }).thread_send(params);

    expect(again.kind === "error" ? again.error.code : again.kind).toBe("scope_denied");
  } finally {
    rig.dispose();
  }
}, 30_000);

// The detector judges every state folder an idle was answered for, in-process included: a second
// SDK state of the same process is not left unaudited.
test("the detector reports a post-idle write in a second state of the same process", async () => {
  const rig = makeRig({ detect: true });
  const log = join(rig.base, "audit");
  const second = join(rig.base, "second");
  try {
    const client = connect({ env: { ...testEnv(rig), FAP_DRIVERS_STATE: second }, home: rig.base });
    const thread = ok(await client.thread_create({ harness: "echo", name: "other" })).thread.thread;
    await quiet(client, thread);
    const record = await readRecord(threadPath(second, thread));
    if (record === undefined) throw new Error("no record");

    await saveRecord(second, { ...record, name: "after idle" });

    const caught = afterIdle(log).filter((line) => line.includes(`threads/${thread}`));
    writeFileSync(log, "");
    expect(caught.length).toBeGreaterThan(0);
  } finally {
    rig.dispose();
  }
}, 30_000);
