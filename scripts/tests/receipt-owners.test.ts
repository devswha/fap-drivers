import { FIXTURE_DEVICE } from "./support/thread-tools.ts";
import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import { connect } from "../sdk.ts";
import { fingerprint } from "../src/core/receipts/idempotency.ts";
import { isRecord } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { openSteer } from "../src/core/thread-store/steers.ts";
import { loadPointers } from "../src/device/pointers.ts";
import type { ToolCall } from "../src/device/tools-port.ts";
import { ops } from "../src/ops/index.ts";
import { clientFor, ok, quiet, testEnv } from "./support/client.ts";
import { sealPointers, unsealPointers } from "./support/pointer-seal.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

test("a dead sender's promoted steer replays the original follow-up slot", async () => {
  const rig = makeRig();
  const client = clientFor(rig);
  const dir = await rig.thread({ mode: "rpc" });
  const thread = basename(dir);
  try {
    await rig.queue(dir, "first");
    await runThread(dir);
    const params = ops.thread_send.parse({
      thread: "echo",
      message: "once",
      delivery: "steer",
      idempotency_key: "k",
    });
    const { slot } = await openSteer(dir, {
      target: TurnId("t0001"),
      message: "once",
      idempotency_key: "k",
      idempotency_fingerprint: fingerprint({ op: "thread_send", key: "k", params }),
    });
    await runThread(dir);
    ok(await client.thread_rename({ thread, name: "former" }));
    const other = await rig.thread({ mode: "rpc" });
    const replay = await client.thread_send(params);
    await quiet(client, thread);
    expect(await client.thread_send(params)).toEqual(replay);
    await quiet(client, basename(other));
    const prompts = rig.fake().flatMap((entry) => {
      if (entry.kind !== "stdin") return [];
      const frame: unknown = JSON.parse(entry.text);
      return isRecord(frame) && frame["type"] === "prompt" ? [frame["message"]] : [];
    });
    expect(prompts).toEqual(["first", "once"]);
    expect(replay).toMatchObject({ kind: "ok", thread, delivery: "follow_up", turn_id: slot });
  } finally {
    rig.dispose();
  }
});

for (const error of [
  { code: "transport_closed" },
  { code: "not_found", details: { reason: "delivery_unknown" } },
  { code: "not_found", details: { prior_effect: true } },
])
  test(`an uncertain first prompt does not inherit resend advice: ${JSON.stringify(error)}`, async () => {
    const rig = makeRig();
    const tools = {
      ...toolsWith([]),
      thread_create: async () => ({
        details: {
          result: {
            kind: "ok",
            device: FIXTURE_DEVICE,
            thread: "01a21400-0000-7000-8000-0000000000a1",
            prompt: {
              error: {
                ...error,
                next_action: "Send the prompt again with a new key.",
              },
            },
          },
        },
      }),
    };
    try {
      const client = connect({ home: rig.base, env: testEnv(rig), tools });
      const answer = await client.thread_create({ harness: "omo", prompt: "once" });
      expect(answer).toMatchObject({
        kind: "ok",
        thread: { thread: "01a21400-0000-7000-8000-0000000000a1" },
        prompt: { delivery: "uncertain", next_action: expect.stringMatching(/read/i) },
      });
    } finally {
      rig.dispose();
    }
  });

test("overlapping pre-refused creates return the key on the last refusal", async () => {
  const rig = makeRig();
  const base = toolsWith([]);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let attempts = 0;
  const tools = {
    ...base,
    thread_create: (async (args) => {
      attempts += 1;
      if (attempts === 1) {
        entered.resolve();
        await release.promise;
      }
      return attempts <= 2
        ? { details: { result: { kind: "error", error: { code: "overloaded", message: "busy" } } } }
        : base.thread_create(args);
    }) satisfies ToolCall,
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  const input = { harness: "omo", name: "twin", idempotency_key: "k" };
  try {
    const first = client.thread_create(input);
    await entered.promise;
    const second = client.thread_create(input);
    release.resolve();
    for (const refused of await Promise.all([first, second]))
      expect(refused).toMatchObject({
        kind: "error",
        error: { details: { tool_code: "overloaded" } },
      });
    expect(await loadPointers(client.settings.stateDir)).toEqual([]);
    ok(await client.thread_create({ ...input, name: "replacement" }));
  } finally {
    release.resolve();
    rig.dispose();
  }
});

test("coalesced and subsequent create replays leave a renamed thread addressable", async () => {
  const rig = makeRig();
  const base = toolsWith([]);
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  const tools = {
    ...base,
    thread_create: (async (args) => {
      const answer = await base.thread_create(args);
      if (++calls === 1) {
        entered.resolve();
        await release.promise;
      }
      return answer;
    }) satisfies ToolCall,
    thread_rename: async () => ({ details: { result: { kind: "ok", name: "after" } } }),
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  const input = { harness: "omo", name: "before", idempotency_key: "k" };
  try {
    const replay = client.thread_create(input);
    await entered.promise;
    const retry = client.thread_create(input);
    release.resolve();
    const first = ok(await replay);
    expect(ok(await retry).thread.thread).toBe(first.thread.thread);
    ok(await client.thread_rename({ thread: "before", name: "after" }));
    expect(ok(await client.thread_create(input)).thread.thread).toBe(first.thread.thread);
    expect(calls).toBe(1);
    expect(await client.thread_read({ thread: "after" })).toMatchObject({
      kind: "ok",
      address: `${FIXTURE_DEVICE}/${first.thread.thread}`,
    });
  } finally {
    release.resolve();
    rig.dispose();
  }
});

test("tools send returns the confirmed delivery when refreshing its pointer fails", async () => {
  const rig = makeRig();
  const asked: Record<string, unknown>[] = [];
  const base = toolsWith(asked);
  const remotes = join(rig.base, "state", "remotes");
  const tools = {
    ...base,
    thread_send: (async (args) => {
      const answer = await base.thread_send(args);
      sealPointers(remotes);
      return answer;
    }) satisfies ToolCall,
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  try {
    ok(await client.thread_create({ harness: "omo", name: "one" }));
    const sent = await client.thread_send({ thread: "one", message: "once" });
    expect(sent).toMatchObject({ kind: "ok", warning: expect.any(String), turn_id: "3" });
    expect(asked.filter((call) => call["op"] === "thread_send")).toHaveLength(1);
  } finally {
    unsealPointers(remotes);
    rig.dispose();
  }
});
