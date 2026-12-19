import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { ok, quietAll } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig({ detect: true });
  reach = makeReach(rig, "hc");
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  rig.dispose();
});

test("a forwarded send and receiver-side retries share one turn across scope flags", async () => {
  const { thread } = ok(await reach.there.thread_create({ harness: "echo" })).thread;
  const input = { thread, message: "once", idempotency_key: "same-send" };
  const far = reach.client().device("peer");
  expect(await far.thread_send({ ...input, all_scope: true })).toMatchObject({
    kind: "ok",
    turn_id: "t0001",
  });

  for (const retry of [input, { ...input, all_scope: false }]) {
    expect(await reach.there.thread_send(retry)).toMatchObject({
      kind: "ok",
      turn_id: "t0001",
    });
    expect(await far.thread_send(retry)).toMatchObject({ kind: "ok", turn_id: "t0001" });
  }
  expect(await reach.there.thread_send({ ...input, message: "different request" })).toMatchObject({
    kind: "error",
    error: { code: "idempotency_conflict" },
  });
  expect(ok(await reach.there.thread_read({ thread })).thread.turns).toBe(1);
});

test("a wider cached receipt does not authorize a cross-workspace retry", async () => {
  const owner = reach.owner({ FAP_DRIVERS_WORKSPACE: join(rig.base, "another-workspace") });
  const { thread } = ok(await owner.thread_create({ harness: "echo", cwd: reach.far })).thread;
  const input = { thread, message: "once", idempotency_key: "scoped-send" };
  const far = reach.client().device("peer");
  expect(await far.thread_send({ ...input, all_scope: true })).toMatchObject({
    kind: "ok",
    turn_id: "t0001",
  });

  for (const retry of [input, { ...input, idempotency_key: "fresh-send" }]) {
    expect(await far.thread_send(retry)).toMatchObject({
      kind: "error",
      error: { code: "scope_denied" },
    });
  }
  expect(await owner.thread_send(input)).toMatchObject({ kind: "ok", turn_id: "t0001" });
  expect(ok(await owner.thread_read({ thread })).thread.turns).toBe(1);
});

test("a UUID-shaped bare title replays its owner's keyed turn from cache and receipt lookup", async () => {
  const title = Bun.randomUUIDv7();
  const { thread } = ok(await reach.there.thread_create({ harness: "echo", name: title })).thread;
  expect(thread).not.toBe(title);
  const far = reach.client().device("peer");
  const ask = { thread: title, message: "original", idempotency_key: "bare-key" };
  for (const args of [{ ...ask, all_scope: true }, { ...ask, all_scope: true }, ask])
    expect(await far.thread_send(args)).toMatchObject({ kind: "ok", thread, turn_id: "t0001" });
  expect(await far.thread_send({ ...ask, message: "changed" })).toMatchObject({
    kind: "error",
    error: { code: "idempotency_conflict" },
  });
  expect(ok(await reach.there.thread_read({ thread })).thread.turns).toBe(1);
});
