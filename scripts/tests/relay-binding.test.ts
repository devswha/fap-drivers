import { expect, test } from "bun:test";
import { Refusal } from "../src/core/primitives/result.ts";
import { savePointer } from "../src/device/pointers.ts";
import { connect } from "../sdk.ts";
import { ok } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

const U = "01a21400-0000-7000-8000-0000000000a1";
const SELF = "00000000000040008000000000000001";
for (const pointer of [true, false]) {
  test(`a qualified relay write requires receiver binding (pointer=${pointer})`, async () => {
    const rig = makeRig({ detect: true });
    try {
      const reach = makeReach(rig, "hc");
      const PATH = reach.program(
        "omo",
        `printf '%s\n' '[{"id":"${SELF}","name":"desk","self":true,"online":true}]'`,
      );
      const calls: Record<string, unknown>[] = [];
      const legacy = toolsWith(calls);
      const tools = {
        thread_create: legacy.thread_create,
        thread_read: legacy.thread_read,
        thread_close: legacy.thread_close,
        thread_interrupt: legacy.thread_interrupt,
        thread_send: legacy.thread_send,
        thread_list: legacy.thread_list,
      };
      const client = connect({ home: rig.base, env: { ...reach.env, PATH }, tools });
      if (pointer) ok(await client.thread_create({ harness: "omo", name: "desk-thread" }));
      const before = calls.length;
      expect(await client.thread_close({ thread: `local/${U}` })).toMatchObject({
        kind: "error",
        error: { code: "unsupported", details: { reason: "identity_unbound" } },
      });
      expect(calls.slice(before)).toEqual([]);
    } finally {
      rig.dispose();
    }
  });
}
test("a bare self-relay read returns the responding whole address", async () => {
  const rig = makeRig();
  try {
    const reach = makeReach(rig, "hc");
    const PATH = reach.program(
      "omo",
      `printf '%s\n' '[{"id":"${SELF}","name":"desk","self":true,"online":true}]'`,
    );
    const tools = {
      ...toolsWith([]),
      thread_read: async () => ({
        details: {
          result: {
            kind: "ok",
            thread: U,
            device: SELF,
            items: [{ role: "assistant", content: "original" }],
          },
        },
      }),
    };
    const client = connect({ home: rig.base, env: { ...reach.env, PATH }, tools });
    expect(await client.device("local").thread_read({ thread: "planner" })).toMatchObject({
      kind: "ok",
      address: `${SELF}/${U}`,
      items: [{ content: "original" }],
    });
    const events = client.device("local").events({ thread: "planner", until_idle: true });
    const refused = await events[Symbol.asyncIterator]()
      .next()
      .catch((error: unknown) => error);
    if (!(refused instanceof Refusal)) throw new Error("expected the monitor remedy");
    const target = /target: "([^"]+)"/.exec(refused.body.next_action ?? "")?.[1];
    expect(target).toBe(`${SELF}/${U}`);
    if (typeof target !== "string") throw new Error("missing monitor target");
    expect(await client.thread_read({ thread: target })).toMatchObject({
      kind: "ok",
      address: target,
    });
  } finally {
    rig.dispose();
  }
});

test("bound reads refuse selector resolution in either metadata location", async () => {
  const rig = makeRig();
  try {
    const reach = makeReach(rig, "hc");
    const PATH = reach.program("omo", `echo '[{"id":"${SELF}","name":"desk","online":true}]'`);
    for (const [outer, inner, expected] of [
      ["id", "id", "ok"],
      ["name", "id", "error"],
      ["id", "alias", "error"],
      ["prefix", "id", "error"],
    ]) {
      const client = connect({
        home: rig.base,
        env: { ...reach.env, PATH },
        tools: {
          ...toolsWith([]),
          callById: async () => ({
            details: {
              result: {
                kind: "ok",
                device: SELF,
                resolution: outer,
                thread: { thread: U, device: SELF, resolution: inner },
                items: [],
              },
            },
          }),
        },
      });
      expect(await client.thread_read({ thread: `${SELF}/${U}` })).toMatchObject(
        expected === "ok"
          ? { kind: "ok", address: `${SELF}/${U}` }
          : { kind: "error", error: { code: "not_found" } },
      );
    }
  } finally {
    rig.dispose();
  }
});

test("a legacy pointer without a whole remote ID prints no monitor target", async () => {
  const rig = makeRig();
  try {
    const reach = makeReach(rig, "hc");
    const bound: unknown[] = [];
    const client = connect({
      env: reach.env,
      home: rig.base,
      tools: {
        ...toolsWith([]),
        callById: async (args) => {
          bound.push(args);
          return { details: { result: { kind: "ok", closed: true } } };
        },
      },
    });
    await savePointer(client.settings.stateDir, {
      id: U,
      kind: "omo-threads",
      device: "station",
      harness: "omo",
      name: "planner",
      thread: "old-selector",
      idempotency_key: "first",
      state: "open",
      last_seen: null,
    });
    const event = client.events({ thread: U, until_idle: true });
    const refused = await event[Symbol.asyncIterator]()
      .next()
      .catch((e: unknown) => e);
    expect(refused instanceof Refusal ? refused.body : undefined).toMatchObject({
      code: "not_found",
      details: { reason: "not_a_whole_id" },
    });
    const closed = await client.thread_close({ thread: U });
    expect(bound).toEqual([]);
    expect(closed).toMatchObject({
      kind: "error",
      error: { code: "not_found", details: { reason: "not_a_whole_id" } },
    });
  } finally {
    rig.dispose();
  }
});

test("bound read requires nested and outer receiver identities to agree", async () => {
  const rig = makeRig();
  try {
    const reach = makeReach(rig, "hc");
    const PATH = reach.program("omo", `echo '[{"id":"${SELF}","name":"desk","online":true}]'`);
    for (const device of [SELF, "00000000000040008000000000000002"]) {
      const client = connect({
        env: { ...reach.env, PATH },
        home: rig.base,
        tools: {
          ...toolsWith([]),
          callById: async () => ({
            details: {
              result: { kind: "ok", device: SELF, thread: { device, thread: U }, items: [] },
            },
          }),
        },
      });
      const result = await client.thread_read({ thread: `${SELF}/${U}` });
      expect(result).toMatchObject(
        device === SELF
          ? { kind: "ok", address: `${SELF}/${U}` }
          : { kind: "error", error: { code: "device_unavailable" } },
      );
    }
  } finally {
    rig.dispose();
  }
});
