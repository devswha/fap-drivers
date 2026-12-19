import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  claimKey,
  fingerprint,
  keyLease,
  matchesFingerprint,
  type Call,
} from "../src/core/receipts/idempotency.ts";
import { ThreadId, TurnId } from "../src/core/primitives/ids.ts";

const THREAD = "01a21400-0000-7000-8000-0000000000a1";
const sha = (value: object): string =>
  new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

// A record written before canonical fingerprints hashed the parsed request in the order its parser
// emitted it: without the scope, or before sisyphuslabs/omo-harness-skill#62 with it right after the thread. A change to the
// order ops/fields.ts declares must not turn those keys into idempotency_conflict.
test("a parameter order change turns no recorded key into idempotency_conflict", async () => {
  const parsed = { thread: THREAD, message: "once", delivery: "steer", idempotency_key: "k" };
  const reordered: Call = {
    op: "thread_send",
    key: "k",
    params: { idempotency_key: "k", delivery: "steer", message: "once", thread: THREAD },
  };
  const create: Call = {
    op: "thread_create",
    key: "c",
    params: { idempotency_key: "c", name: "n", harness: "echo", device: "peer" },
  };
  const state = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-keys-"));
  try {
    const slot = keyLease(state, reordered);
    mkdirSync(dirname(slot), { recursive: true });
    writeFileSync(
      slot,
      JSON.stringify({ thread: THREAD, turn_id: "t0001", fingerprint: sha(parsed) }),
    );

    expect(await claimKey(state, reordered)).toEqual({
      kind: "made",
      made: { thread: ThreadId(THREAD), turn_id: TurnId("t0001") },
    });
    const scoped = { thread: THREAD, all_scope: true, message: "once", delivery: "steer" };
    expect(matchesFingerprint(reordered, sha({ ...scoped, idempotency_key: "k" }))).toBe(true);
    const asked = { harness: "echo", name: "n", idempotency_key: "c", device: "peer" };
    expect(matchesFingerprint(create, sha(asked))).toBe(true);
    expect(fingerprint(reordered)).toBe(fingerprint({ ...reordered, params: parsed }));
  } finally {
    rmSync(state, { recursive: true, force: true });
  }
});
