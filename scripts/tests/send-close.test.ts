import { expect, test } from "bun:test";
import { basename } from "node:path";
import { isTurnId } from "../src/core/primitives/ids.ts";
import { listSlots } from "../src/core/thread-store/slots.ts";
import { turnFiles } from "../src/core/thread-store/turns.ts";
import { gateCall, reached } from "./support/call-gate.ts";
import { clientFor, ok, quiet } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";

for (const delivery of ["follow_up", "steer"] as const) {
  test(`a ${delivery} paused before publication cannot add a slot after close`, async () => {
    const rig = makeRig();
    const client = clientFor(rig);
    const dir = await rig.thread({ mode: "rpc" });
    const thread = basename(dir);
    try {
      rig.hold();
      const first = ok(await client.thread_send({ thread, message: "first" }));
      if (!("turn_id" in first) || !isTurnId(first.turn_id))
        throw new Error("first send did not open a turn");
      await reached(rig.held);
      const gate =
        delivery === "steer"
          ? "thread-store/steers.ts:openSteer"
          : "thread-store/turns.ts:openTurn";
      const params = { thread, delivery, message: "late", idempotency_key: "late-send" };
      const sender = await gateCall(rig, gate, "thread_send", params);
      try {
        rig.release();
        await reached(turnFiles(dir, first.turn_id).result);
        expect(ok(await client.thread_close({ thread, force: true })).closed).toBe(true);
      } finally {
        await sender.release();
      }
      const result = await sender.done;
      expect(result.code, result.err).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ kind: "error", error: { code: "closed" } });
      expect(await listSlots(dir)).toEqual([first.turn_id]);
      expect(await client.thread_send(params)).toMatchObject({
        kind: "error",
        error: { code: "closed" },
      });
    } finally {
      rig.release();
      await quiet(client, thread);
      rig.dispose();
    }
  }, 30_000);
}

test("a keyed send published before close replays without a new slot", async () => {
  const rig = makeRig();
  const client = clientFor(rig);
  const dir = await rig.thread({ mode: "rpc" });
  const thread = basename(dir);
  const params = { thread, message: "accepted", idempotency_key: "accepted-send" };
  try {
    const first = ok(await client.thread_send(params));
    if (!("turn_id" in first) || !isTurnId(first.turn_id))
      throw new Error("send did not open a turn");
    await reached(turnFiles(dir, first.turn_id).result);
    expect(ok(await client.thread_close({ thread, force: true })).closed).toBe(true);
    expect(ok(await client.thread_send(params))).toMatchObject({ turn_id: first.turn_id });
    expect(await listSlots(dir)).toEqual([first.turn_id]);
  } finally {
    await quiet(client, thread);
    rig.dispose();
  }
}, 30_000);
