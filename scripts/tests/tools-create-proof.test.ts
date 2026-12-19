import { expect, test } from "bun:test";
import { connect } from "../sdk.ts";
import { loadPointers } from "../src/device/pointers.ts";
import { makeRig } from "./support/rig.ts";
import { testEnv } from "./support/client.ts";
import { toolsWith, FIXTURE_DEVICE } from "./support/thread-tools.ts";
test("an unaddressable tools create reply keeps an unknown claim, not a success monitor", async () => {
  const rig = makeRig();
  try {
    let creates = 0;
    const client = connect({
      home: rig.base,
      env: testEnv(rig),
      tools: {
        ...toolsWith([]),
        thread_create: async () => {
          creates++;
          return {
            details: {
              result: {
                kind: "ok",
                thread: { device: FIXTURE_DEVICE, thread: "old-selector" },
                prompt: { turn_id: "t0001" },
              },
            },
          };
        },
      },
    });
    const args = { harness: "omo", name: "worker", prompt: "go", idempotency_key: "original" };
    const first = await client.thread_create(args);
    const retry = await client.thread_create(args);
    const [p] = await loadPointers(client.settings.stateDir);
    expect(p).toMatchObject({ state: "pending", idempotency_key: "original" });
    for (const answer of [first, retry])
      expect(answer).toMatchObject({
        kind: "error",
        error: {
          code: "device_unavailable",
          details: { reason: "delivery_unknown", pointer: p?.id, idempotency_key: "original" },
        },
      });
    expect(creates).toBe(1);
  } finally {
    rig.dispose();
  }
});
