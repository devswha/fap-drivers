import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { loadPointers } from "../src/device/pointers.ts";
import type { ToolCall } from "../src/device/tools-port.ts";
import { ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

// A create that stored anything keeps its pointer and key and says what it stored; one omo
// refused outright is that refusal, with nothing kept.

const B = "00000000000040008000000000000003";
const U = "01a21304-68a0-7118-9d5c-271623044437";

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "hc");
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  await quietAll(reach.client());
  rig.dispose();
});

const refusing =
  (asked: Record<string, unknown>[], error: object): ToolCall =>
  async (args) => {
    asked.push({ op: "thread_create", ...args });
    return { details: { result: { kind: "error", error } } };
  };

test("a device create that stored its thread and turn before its runner failed keeps its pointer, and its key replays it", async () => {
  const blocked = join(rig.base, "no-terminal");
  writeFileSync(blocked, "");
  rig.set("FAKE_HC_BG_FAIL", blocked);
  const client = reach.client({ FAKE_HC_BG_FAIL: blocked });
  const asked = { harness: "echo", prompt: "first", idempotency_key: "k-part" };

  const made = await client.device("far-box").thread_create(asked);
  const there = ok(await reach.there.thread_list({})).threads;
  const kept = await loadPointers(client.settings.stateDir);

  expect(there).toHaveLength(1);
  expect(there[0]).toMatchObject({ turns: 1 });
  const thread = there[0]?.thread;
  expect(kept.map((pointer) => pointer.idempotency_key)).toEqual(["k-part"]);
  expect(made).toMatchObject({
    kind: "error",
    error: {
      code: "device_unavailable",
      details: {
        reason: "delivery_unknown",
        pointer: kept[0]?.id,
        idempotency_key: "k-part",
        thread,
      },
    },
  });

  if (made.kind === "error") {
    expect(made.error.next_action).toContain(thread ?? "missing");
    expect(made.error.next_action).not.toContain("repeat thread_create");
  }
  rmSync(blocked);
  const again = ok(await client.device("far-box").thread_create(asked));
  const read = ok(await client.thread_read({ thread: `far-box/${thread}`, wait_ms: WAIT_MS }));

  expect(again.thread.thread).toBe(thread ?? "");
  expect(read).toMatchObject({ turn: { status: "success", response: "echo: first" } });
  expect(ok(await reach.there.thread_list({})).threads).toMatchObject([{ turns: 1 }]);
  expect(await loadPointers(client.settings.stateDir)).toHaveLength(1);
});

test("a first prompt omo did not start answers the thread it created, kept by its pointer, never another create", async () => {
  const asked: Record<string, unknown>[] = [];
  const tools = {
    ...toolsWith(asked),
    thread_create: refusing(asked, {
      code: "prompt_not_started",
      message: `Thread ${U} was created on device ${B}, but its first prompt did not start a turn.`,
      next_action: `Read ${U} with thread_read, then send the prompt with thread_send.`,
      details: { thread: U, device: B, delivery_id: "d1", state: "pending" },
    }),
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });

  const made = await client
    .device("far-box")
    .thread_create({ harness: "omo", name: "np", prompt: "hi" });
  ok(await client.thread_read({ thread: "np" }));

  const pointers = await loadPointers(client.settings.stateDir);
  const key = asked[0]?.["idempotency_key"];
  expect(typeof key).toBe("string");
  expect(made).toMatchObject({
    kind: "ok",
    pointer: pointers[0]?.id,
    idempotency_key: key,
    thread: { thread: U },
    prompt: {
      thread: U,
      delivery: "failed",
      error: { code: "prompt_not_started" },
      next_action: `Read ${U} with thread_read, then send the prompt with thread_send.`,
    },
  });
  expect(pointers).toMatchObject([{ state: "open", thread: U, idempotency_key: key }]);
  expect(asked.map((call) => call["op"])).toEqual(["thread_create", "thread_read"]);
  expect(asked[1]?.["thread"]).toBe(U);
});

test("a second create of a key with other arguments is omo's definite refusal, the first create kept", async () => {
  const asked: Record<string, unknown>[] = [];
  const client = connect({ env: testEnv(rig), home: rig.base, tools: toolsWith(asked) });
  const first = ok(
    await client
      .device("far-box")
      .thread_create({ harness: "omo", name: "a", idempotency_key: "k" }),
  );
  const conflicting = {
    code: "idempotency_conflict",
    message: "The idempotency key was already used with different arguments.",
    next_action: "Retry with a new idempotency_key.",
  };
  // A second machine's state, which knows nothing of the key: only omo can refuse it.
  const again = connect({
    env: testEnv(rig),
    home: rig.base,
    state_dir: join(rig.base, "second-state"),
    tools: { ...toolsWith(asked), thread_create: refusing(asked, conflicting) },
  });

  const second = await again
    .device("far-box")
    .thread_create({ harness: "omo", name: "b", idempotency_key: "k" });

  expect(second).toMatchObject({
    kind: "error",
    error: {
      code: "idempotency_conflict",
      next_action: conflicting.next_action,
      details: { tool_code: "idempotency_conflict" },
    },
  });
  expect(second.kind === "error" ? second.error.details?.["reason"] : "ok").toBeUndefined();
  const pointers = await loadPointers(client.settings.stateDir);
  expect(pointers.map((pointer) => pointer.id)).toEqual(["pointer" in first ? first.pointer : ""]);
  expect(await loadPointers(again.settings.stateDir)).toEqual([]);
});

test("a device create whose key the device holds for other arguments names no thread and keeps nothing", async () => {
  const original = ok(
    await reach.there.thread_create({ harness: "echo", name: "original", idempotency_key: "s" }),
  );
  const client = reach.client();

  const made = await client
    .device("far-box")
    .thread_create({ harness: "echo", name: "other", prompt: "no", idempotency_key: "s" });

  expect(made).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
  const details = made.kind === "error" ? (made.error.details ?? {}) : {};
  expect(Object.values(details)).not.toContain(original.thread.thread);
  expect(details["reason"]).toBe("arguments_differ");
  expect(await loadPointers(client.settings.stateDir)).toEqual([]);
  expect(ok(await reach.there.thread_list({})).threads).toMatchObject([
    { name: "original", turns: 0 },
  ]);
});

const ADMISSION = [
  {
    code: "name_conflict",
    message: `A thread named "taken" (${U}) already exists.`,
    next_action: "Call thread_list to reuse that thread by id, or pass a different name.",
  },
  {
    code: "device_offline",
    message: `Device ${B} is offline.`,
    next_action: "Retry when that device is online; nothing was queued.",
    details: { device: B },
  },
  {
    code: "relay_requires_paid_plan",
    message: "Reaching sessions on other devices needs a paid plan.",
    next_action: "Upgrade the plan to use other devices, or work with threads on this device.",
  },
];

for (const refusal of ADMISSION) {
  test(`a create omo refuses with ${refusal.code} before opening anything keeps nothing and says what omo said`, async () => {
    const asked: Record<string, unknown>[] = [];
    const tools = { ...toolsWith(asked), thread_create: refusing(asked, refusal) };
    const client = connect({ env: testEnv(rig), home: rig.base, tools });

    const made = await client.device(B).thread_create({ harness: "omo", name: "taken" });

    expect(made).toMatchObject({
      kind: "error",
      error: {
        message: refusal.message,
        next_action: refusal.next_action,
        details: { tool_code: refusal.code },
      },
    });
    expect(made.kind === "error" ? made.error.details?.["reason"] : "ok").toBeUndefined();
    expect(await loadPointers(client.settings.stateDir)).toEqual([]);
  });
}

test("a create omo refuses for a newer gateway schema keeps nothing and says only what omo said", async () => {
  const asked: Record<string, unknown>[] = [];
  const schema = {
    code: "gateway_schema_too_new",
    message:
      "This omo build reads gateway schema 4, but this machine's store is at 5. Nothing was sent or changed.",
    next_action: "Update omo with `omo update`, restart this session, then retry.",
    details: { gateway_schema: 5, binary_schema: 4 },
  };
  const tools = { ...toolsWith(asked), thread_create: refusing(asked, schema) };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });

  const made = await client
    .device("far-box")
    .thread_create({ harness: "omo", name: "new", prompt: "hi", idempotency_key: "k-new" });

  expect(made).toMatchObject({
    kind: "error",
    error: {
      message: schema.message,
      next_action: schema.next_action,
      details: { tool_code: "gateway_schema_too_new" },
    },
  });
  expect(made.kind === "error" ? made.error.details?.["reason"] : "ok").toBeUndefined();
  expect(await loadPointers(client.settings.stateDir)).toEqual([]);
});
