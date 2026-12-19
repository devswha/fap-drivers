import { expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { ok, testEnv } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

// A send to another machine without a key gets one made up for it, so its record (forwarded-keys/)
// answers a retry after a lost reply. No caller holds that key once the receipt is back, so its
// record goes then; a key the caller gave keeps its record for the caller's retries.
test("a made-up send key leaves no record once its receipt is back; a caller's key keeps one", async () => {
  const rig = makeRig();
  try {
    const asked: Record<string, unknown>[] = [];
    const client = connect({ home: rig.base, env: testEnv(rig), tools: toolsWith(asked) });
    const records = join(rig.base, "state", "forwarded-keys");
    const kept = () => (existsSync(records) ? readdirSync(records) : []);
    ok(await client.thread_create({ harness: "omo", name: "one" }));

    ok(await client.thread_send({ thread: "one", message: "no key" }));
    expect(asked.at(-1)).toMatchObject({ op: "thread_send", idempotency_key: expect.any(String) });
    expect(kept()).toEqual([]);

    ok(await client.thread_send({ thread: "one", message: "keyed", idempotency_key: "mine" }));
    expect(kept()).toHaveLength(1);
  } finally {
    rig.dispose();
  }
});
