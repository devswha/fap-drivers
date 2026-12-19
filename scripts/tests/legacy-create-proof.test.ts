import { join } from "node:path";
import { readFileSync } from "node:fs";
import { ok, quietAll } from "./support/client.ts";
import { expect, test } from "bun:test";
import { connect } from "../sdk.ts";
import { savePointer } from "../src/device/pointers.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";
const pointer = "01a20000-0000-7000-8000-000000000001";
const input = { name: "worker", idempotency_key: "legacy" };
test("a pre-fingerprint tools pointer cannot prove the absence of the original prompt", async () => {
  const rig = makeRig();
  try {
    const reach = makeReach(rig, "hc");
    const calls: Record<string, unknown>[] = [];
    const tools = toolsWith(calls);
    const client = connect({ env: reach.env, home: rig.base, tools });
    await tools.thread_create({ ...input, prompt: "requested work" });
    await savePointer(client.settings.stateDir, {
      id: pointer,
      kind: "omo-threads",
      device: "station",
      harness: "omo",
      ...input,
      state: "open",
      last_seen: null,
      thread: "01a21400-0000-7000-8000-0000000000a1",
    });
    expect(
      await client.device("station").thread_create({ ...input, harness: "omo" }),
    ).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
    expect(calls.filter((call) => call["op"] === "thread_create")).toHaveLength(1);
  } finally {
    rig.dispose();
  }
});

for (const prompt of [undefined, "original work"])
  test(`legacy reach receipt proves model and first turn (prompt=${prompt !== undefined})`, async () => {
    const rig = makeRig({ detect: true });
    const reach = makeReach(rig, "hc");
    try {
      const args = { ...input, harness: "echo", model: "m1", ...(prompt && { prompt }) };
      const first = ok(await reach.there.thread_create(args));
      const id = first.thread.thread;
      if (prompt) ok(await reach.there.thread_read({ thread: id, wait_ms: 30000 }));
      const roster = JSON.stringify({
        machines: [{ name: "builder[CLI]", host: "station", state: "connected" }],
      });
      const client = reach.client({ FAKE_HC_MACHINES: roster });
      await savePointer(client.settings.stateDir, {
        id: pointer,
        kind: "reach",
        reach: "hc",
        device: "station",
        harness: "echo",
        ...input,
        state: "open",
        last_seen: null,
        thread: id,
      });
      const replay = await client.device("builder[CLI]").thread_create(args);
      expect(replay).toMatchObject({
        kind: "ok",
        pointer,
        thread: { thread: id, model: "m1" },
        ...(prompt && { prompt: { turn_id: "t0001", thread: id } }),
      });
      expect(
        await client.device("builder[CLI]").thread_create({ ...args, model: "m2" }),
      ).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
      expect(ok(await reach.there.thread_read({ thread: id })).thread.turns).toBe(prompt ? 1 : 0);
    } finally {
      await quietAll(reach.there);
      rig.dispose();
    }
  });

test("legacy reach create recovery requires matching receiver evidence without adding scope", async () => {
  const rig = makeRig({ detect: true });
  const reach = makeReach(rig, "hc");
  try {
    const args = { ...input, harness: "echo" };
    const { thread } = ok(await reach.there.thread_create(args)).thread;
    const capture = join(rig.base, "recovery.json");
    const PATH = reach.program(
      "hc",
      `if [ "$1" = exec ]; then tee '${capture}' | '${join(rig.base, "reach-bin", "hc")}' "$@"; else exec '${join(rig.base, "reach-bin", "hc")}' "$@"; fi`,
    );
    const client = reach.client({ PATH });
    await savePointer(client.settings.stateDir, {
      id: pointer,
      kind: "reach",
      reach: "hc",
      device: "station",
      harness: "echo",
      ...input,
      state: "open",
      last_seen: null,
      thread,
    });
    expect(await client.device("station").thread_create(args)).toMatchObject({
      kind: "ok",
      pointer,
      thread: { thread },
    });
    expect(readFileSync(capture, "utf8")).not.toMatch(/"all_scope"\s*:\s*true/);
    const other = { ...args, idempotency_key: "original-prompt" };
    const prior = ok(await reach.there.thread_create({ ...other, name: "asked", prompt: "work" }));
    await savePointer(client.settings.stateDir, {
      id: Bun.randomUUIDv7(),
      kind: "reach",
      reach: "hc",
      device: "station",
      harness: "echo",
      name: "asked",
      idempotency_key: other.idempotency_key,
      state: "open",
      last_seen: null,
      thread: prior.thread.thread,
    });
    expect(await client.device("station").thread_create({ ...other, name: "asked" })).toMatchObject(
      { kind: "error", error: { code: "idempotency_conflict" } },
    );
    await reach.there.thread_read({ thread: prior.thread.thread, wait_ms: 30000 });
  } finally {
    await quietAll(reach.there);
    rig.dispose();
  }
});
