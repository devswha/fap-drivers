import { FIXTURE_DEVICE } from "./support/thread-tools.ts";
import { expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import type { ToolCall } from "../src/device/tools-port.ts";
import { ok, testEnv } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

for (const op of ["create", "send", "steer", "rename", "set_model"] as const) {
  test(`tools ${op}: replay after failed key indexing returns the original receiver receipt`, async () => {
    const rig = makeRig();
    const index = join(
      rig.base,
      "state",
      ...(op === "create" ? ["remotes", "keys"] : ["forwarded-keys"]),
    );
    let calls = 0;
    const owner: ToolCall = async (args) => {
      calls++;
      if (existsSync(index) && calls === 1) chmodSync(index, 0o555);
      const result =
        op === "send" || op === "steer"
          ? {
              turn_id: String(calls),
              delivery: args["delivery"] === "steer" ? "steered" : "started",
            }
          : {
              thread: {
                thread: op === "create" ? Bun.randomUUIDv7() : args["thread"],
                device: FIXTURE_DEVICE,
                name: args["name"],
                model: args["model"],
                updated_at: String(calls),
              },
            };
      return { details: { result: { kind: "ok", ...result } } };
    };
    const tools = { ...toolsWith([]), [op === "steer" ? "thread_send" : `thread_${op}`]: owner };
    const fresh = () => connect({ home: rig.base, env: testEnv(rig), tools });
    const key = { idempotency_key: "same" };
    const ask = () => {
      const client = fresh();
      if (op === "create") return client.thread_create({ harness: "omo", name: "one", ...key });
      if (op === "set_model")
        return client.thread_set_model({ thread: "one", model: "new", ...key });
      if (op === "rename") return client.thread_rename({ thread: "one", name: "two", ...key });
      return client.thread_send({
        thread: "one",
        message: "once",
        ...(op === "steer" && { delivery: "steer" }),
        ...key,
      });
    };
    try {
      if (op !== "create") ok(await fresh().thread_create({ harness: "omo", name: "one" }));
      const first = await ask();
      expect(first).toMatchObject({ kind: "ok", warning: expect.any(String) });
      if (first.kind !== "ok") throw new Error(first.error.message);
      const { warning: _warning, ...receipt } = first;
      if (op === "send" || op === "steer")
        expect(receipt).toMatchObject({
          turn_id: "1",
          delivery: op === "send" ? "started" : "steered",
        });
      chmodSync(index, 0o755);
      expect(await ask()).toMatchObject(receipt);
      expect(calls).toBe(1);
    } finally {
      if (existsSync(index)) chmodSync(index, 0o755);
      rig.dispose();
    }
  });
}
