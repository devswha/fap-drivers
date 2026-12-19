import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { connect } from "../sdk.ts";
import { gateCall, reached, startCall } from "./support/call-gate.ts";
import { clientFor, ok, quiet, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const slotOf = (rig: Rig, op: string, key: string) =>
  join(
    rig.base,
    "state",
    "idempotency",
    `${new Bun.CryptoHasher("sha256").update(`${op}\n${key}`).digest("hex")}.json`,
  );

// This machine's boot id where it has one, so a kernel-form start with a bad tick names a real boot.
const BOOT_ID = "/proc/sys/kernel/random/boot_id";
const BOOT = `boot:${existsSync(BOOT_ID) ? readFileSync(BOOT_ID, "utf8").trim() : "0b7c2f9e-5d4a-4c11-9a77-2f3e8d1c6b40"}`;

// A live sender whose pending claim carries a start that is no valid start (a placeholder, a prefix
// with a bad payload, an impossible date) cannot be identified: a retry waits for it instead of
// taking its key and sending the message a second time.
const BAD_STARTS = [
  "never",
  "boot:never",
  "utc:never",
  "not a start",
  "Mon Feb 31 10:00:00 2026",
  "utc:Mon Feb 31 10:00:00 2026",
  "boot:never:42",
  `${BOOT}:18446744073709551616`,
  `${BOOT}:1200:7`,
  `${BOOT}:-5`,
  `${BOOT}:12.5`,
  "boot:not-a-uuid:1200",
  "utc:Thu Jan  1 00:00:00 0070",
  "Thu Jan  1 00:00:00 0070",
  "utc:Fri Dec 31 23:59:59 9999",
];
for (const bad of BAD_STARTS)
  test(`a retry waits for a live sender whose claim records the start ${JSON.stringify(bad)}`, async () => {
    const rig = makeRig({ detect: true });
    const dir = await rig.thread({ mode: "print" });
    const thread = basename(dir);
    try {
      const params = { thread, message: "once", idempotency_key: "placeholder" };
      const sender = await gateCall(rig, "thread-store/turns.ts:openTurn", "thread_send", params);
      const slot = slotOf(rig, "thread_send", "placeholder");
      const claim: unknown = JSON.parse(readFileSync(slot, "utf8"));
      writeFileSync(slot, JSON.stringify({ ...Object(claim), started_at: bad }));
      const waiting = join(rig.base, "waiting");
      const retry = startCall(
        rig,
        "thread_send",
        params,
        { ...testEnv(rig), WAIT_WITNESS: waiting },
        ["faults.ts"],
      );
      await Promise.race([retry.done, reached(waiting)]);
      expect((await sender.release()).code).toBe(0);
      expect((await retry.done).code).toBe(0);
      await quiet(clientFor(rig), thread);
      expect(readdirSync(join(dir, "turns"))).toEqual(["t0001"]);
    } finally {
      rig.dispose();
    }
  }, 60_000);

// The original owner of a key may be known only once the key's first call completes (its claim):
// the caller's workspace scope applies to that owner too. Thread A (this workspace) is named "n"
// when the first call starts; meanwhile it is renamed and a thread B of another workspace takes the
// name. A call from that workspace waits on the key and finds A's receipt: it is refused by scope.
for (const op of ["thread_send", "thread_rename"] as const) {
  test(`a ${op} whose key turns out to own a thread of another workspace is refused by scope`, async () => {
    const rig = makeRig();
    try {
      const client = clientFor(rig);
      const a = ok(await client.thread_create({ harness: "echo", name: "n" })).thread.thread;
      const params =
        op === "thread_send"
          ? { thread: "n", message: "hello", idempotency_key: "scoped" }
          : { thread: "n", name: "renamed", idempotency_key: "scoped" };
      const first =
        op === "thread_send"
          ? await gateCall(rig, "thread-store/turns.ts:openTurn", op, params)
          : await gateCall(rig, "receipts/idempotency.ts:remember", op, params);
      if (op === "thread_send") ok(await client.thread_rename({ thread: a, name: "moved" }));
      const elsewhere = join(rig.base, "elsewhere");
      Bun.spawnSync(["mkdir", "-p", elsewhere]);
      const env = { ...testEnv(rig), FAP_DRIVERS_WORKSPACE: elsewhere };
      const b = ok(
        await connect({ env, home: rig.base }).thread_create({ harness: "echo", name: "n" }),
      );
      const waiting = join(rig.base, "waiting");
      const second = startCall(rig, op, params, { ...env, WAIT_WITNESS: waiting }, ["faults.ts"]);
      await Promise.race([second.done, reached(waiting)]);
      expect((await first.release()).code).toBe(0);
      const answer = await second.done;
      await quiet(client, a);

      expect(answer.out).toContain('"scope_denied"');
      expect(readdirSync(join(rig.base, "state", "threads", b.thread.thread, "turns"))).toEqual([]);
    } finally {
      rig.dispose();
    }
  }, 60_000);
}
