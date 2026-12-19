import { expect, test } from "bun:test";
import { existsSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadPointers } from "../src/device/pointers.ts";
import { gateCall, startCall, reached } from "./support/call-gate.ts";
import { ok } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
for (const row of [
  "refresh",
  "list refresh",
  "lineage alias",
  "named lineage",
  "close during lineage",
  "open remote",
  "keyed send receipt",
] as const) {
  test(`${row} cannot republish caller state across device idle`, async () => {
    const rig = makeRig({ detect: true }),
      linked = makeReach(rig, "ssh");
    const state = linked.client().settings.stateDir;
    try {
      let thread = "";
      let pointer = "";
      const create = row !== "refresh" && row !== "list refresh" && row !== "keyed send receipt";
      if (!create) {
        const made = ok(
          await linked.client().device("far-box").thread_create({ harness: "echo", name: "there" }),
        );
        thread = made.thread.thread;
        pointer = (await loadPointers(state))[0]?.id ?? "";
      }
      const call = create
        ? await gateCall(
            rig,
            row !== "open remote" ? "subagents/lineage.ts:recordAlias" : "../link/exec.ts:callOn",
            "thread_create",
            { harness: "echo", name: "there" },
            { CALL_DEVICE: "far-box", ...(row === "open remote" ? { PAUSE_AFTER: "1" } : {}) },
            linked.env,
          )
        : row === "keyed send receipt"
          ? await gateCall(
              rig,
              "receipts/receipt-index.ts:indexReceipt",
              "thread_send",
              { thread: `far-box/${thread}`, message: "keyed", idempotency_key: "once" },
              {},
              linked.env,
            )
          : row === "list refresh"
            ? await gateCall(
                rig,
                "../link/exec.ts:callOn",
                "thread_list",
                {},
                { PAUSE_AFTER: "1" },
                linked.env,
              )
            : await gateCall(
                rig,
                "fsp:destination",
                "thread_read",
                { thread: `far-box/${thread}` },
                { PAUSE_MATCH: join(state, "remotes", pointer + ".json") },
                linked.env,
              );
      if (create) thread = readdirSync(join(linked.there.settings.stateDir, "threads"))[0] ?? "";
      const waiting = join(rig.base, "waiting");
      const observer = startCall(
        rig,
        row === "close during lineage" ? "thread_close" : "events",
        { thread: row === "named lineage" ? "there" : `far-box/${thread}` },
        { ...linked.env, WAIT_WITNESS: waiting },
        ["faults.ts"],
      );
      const first = await Promise.race([
        observer.done.then((r) => {
          expect(r.out, r.err).toContain(
            row === "close during lineage" ? '"closed":true' : '"idle"',
          );
          return "idle";
        }),
        reached(waiting).then(() => "waiting"),
      ]);
      if (row === "refresh") rmSync(join(state, "remotes", pointer + ".json"));
      else if (first === "idle") rmSync(state, { recursive: true });
      const done = await call.release();
      expect(done.code, done.err).toBe(0);
      if (row === "refresh")
        expect(existsSync(join(state, "remotes", pointer + ".json"))).toBe(false);
      if (first === "idle" && row !== "refresh") expect(existsSync(state)).toBe(false);
      expect((await observer.done).out).toContain(
        row === "close during lineage" ? '"closed":true' : '"idle"',
      );
      expect(first).toBe("waiting");
    } finally {
      rig.dispose();
    }
  }, 60_000);
}
