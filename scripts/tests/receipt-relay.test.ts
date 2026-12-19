import { expect, test } from "bun:test";
import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { now, waitForFile, writeJson } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { claimLock } from "../src/core/process/lock.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { claimTurn, finishTurn, turnFiles } from "../src/core/thread-store/turns.ts";
import { ok, quiet, WAIT_MS } from "./support/client.ts";
import { omoClient, standInCall, standInOmo } from "./support/omo-stand-in.ts";
import { makeRig } from "./support/rig.ts";
import { movedClock } from "./support/steer-clock.ts";

const device = "00000000000040008000000000000002";
const turn = TurnId("t0001");

test("confirmed relay close returns a warning if its local finalization fails", async () => {
  const rig = makeRig();
  const omo = standInOmo(rig, "unused", false, { code: 1 });
  const client = omoClient(rig, omo);
  const { thread } = ok(
    await client.device(device).thread_create({ harness: "omo", prompt: "one" }),
  ).thread;
  const dir = join(client.settings.stateDir, "threads", thread);
  try {
    await quiet(client, thread);
    standInCall(rig, { call: "close", ran: true, keep: true, lock: dir });
    expect(await client.thread_close({ thread })).toMatchObject({
      kind: "ok",
      thread,
      closed: true,
      reason: "closed",
      warning: expect.any(String),
    });
    chmodSync(dir, 0o755);
    // A second close, whose answer is lost, of a thread already closed.
    standInCall(rig, { call: "close", ran: false });
    expect(await client.thread_close({ thread })).toMatchObject({
      kind: "ok",
      thread,
      closed: true,
    });
  } finally {
    chmodSync(dir, 0o755);
    rig.dispose();
  }
});

test("declined force-close reports a lost turn without an interrupt answer as unknown", async () => {
  const rig = makeRig();
  const client = omoClient(
    rig,
    standInOmo(rig, "remote close", false, {
      code: 0,
      stdout: '{"kind":"ok","closed":false,"reason":"not_live"}',
    }),
  );
  try {
    const { thread } = ok(await client.thread_create({ harness: "omo", name: "job" })).thread;
    const dir = threadPath(client.settings.stateDir, thread);
    await writeJson(join(dir, "session.json"), { id: "session" });
    await rig.queue(dir, "active");
    await claimTurn(dir, turn);
    await claimLock(dir, { at: now(), pid: process.pid });
    const interrupt = waitForFile(turnFiles(dir, turn).interrupt, WAIT_MS);
    const closing = client.thread_close({ thread, force: true });
    expect(await interrupt).toBe(true);
    await finishTurn(dir, { turn_id: turn, status: "lost", response: "", ended_at: now() });
    const result = await closing;
    if (result.kind !== "error") throw new Error("expected close refusal");
    expect(result.error.details?.["unknown_turns"]).toEqual([turn]);
    expect(result.error.details?.["unchanged_turns"] ?? []).toEqual([]);
    expect(result.error.next_action).toMatch(/read/i);
    expect(result.error.next_action).not.toMatch(/again/i);
  } finally {
    rig.dispose();
  }
});

for (const interrupted of [true, false]) {
  test(`interrupt ${interrupted} answers while a processed steer reply is held`, async () => {
    const rig = makeRig();
    rig.hold();
    const gate = join(rig.base, "steer-release");
    const omo = standInOmo(rig, "unused", false, { code: 1 });
    // The steer is taken and its answer held at the gate; the listing says when nothing runs.
    standInCall(
      rig,
      { call: "steer", ran: true, keep: true, hold: gate },
      { call: "list", ran: true, idle: `${gate}.idle` },
      { call: "interrupt", ran: false, answer: JSON.stringify({ kind: "ok", interrupted }) },
    );
    const time = movedClock();
    const client = omoClient(rig, omo, time.clock);
    const { thread } = ok(
      await client.device(device).thread_create({ harness: "omo", prompt: "first" }),
    ).thread;
    const params = { thread, message: "once", delivery: "steer", idempotency_key: "s" } as const;
    try {
      expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
      const sending = client.thread_send(params);
      expect(await waitForFile(`${gate}.held`, WAIT_MS)).toBe(true);
      rig.release();
      expect(await waitForFile(`${gate}.idle`, WAIT_MS)).toBe(true);
      // The steer's deadline passes on its own clock while its reply is still held.
      await time.armed();
      time.move(10_000);
      expect(await sending).toMatchObject({ status: "pending" });
      expect(await client.thread_interrupt({ thread })).toMatchObject({
        kind: "ok",
        interrupted,
        turn_id: turn,
      });
      expect(ok(await client.thread_read({ thread })).turn?.status).toBe(
        interrupted ? "interrupted" : "running",
      );
      // The held reply of an interrupted turn never comes: its answer is lost, not delivered. The
      // gate is published whole: the fake reads it as soon as it exists.
      writeFileSync(`${gate}.tmp`, interrupted ? "lost" : "");
      renameSync(`${gate}.tmp`, gate);
      await quiet(client, thread);
      expect(await client.thread_send(params)).toMatchObject({
        thread,
        turn_id: turn,
        delivery: interrupted ? "uncertain" : "steer",
      });
    } finally {
      rig.release();
      writeFileSync(gate, "");
      await quiet(client, thread);
      rig.dispose();
    }
  }, 20_000);
}
