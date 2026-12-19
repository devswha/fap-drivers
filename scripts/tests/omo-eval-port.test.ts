import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect, type ThreadTools, type ToolAnswer } from "../sdk.ts";
import { ok, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { FIXTURE_DEVICE } from "./support/thread-tools.ts";

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

type Call = { readonly op: string; readonly args: Readonly<Record<string, unknown>> };

// Built like omo's eval `tool` object: a proxy whose `get` answers a function for every name, where
// an absent tool rejects with "Unknown tool <name>", and which reports no names to `in` or keys.
// Its thread_read answers as omo's does: the bare whole thread ID, no device.
const omoEvalTool = (): { readonly tool: ThreadTools; readonly calls: Call[] } => {
  const calls: Call[] = [];
  const threads = new Set<string>();
  const answer = async (result: Record<string, unknown>): Promise<ToolAnswer> => ({
    details: { result: { kind: "ok", ...result } },
  });
  const real: ThreadTools = {
    thread_create: () => {
      const thread = Bun.randomUUIDv7();
      threads.add(thread);
      return answer({ thread: { thread, status: "idle", device: FIXTURE_DEVICE } });
    },
    thread_read: (args) => {
      const asked = String(args["thread"]);
      const thread = asked.slice(asked.indexOf("/") + 1);
      if (!threads.has(thread))
        return Promise.resolve({
          details: { result: { kind: "error", error: { code: "not_found" } } },
        });
      return answer({ thread, items: [{ role: "assistant", content: "pong" }], truncated: false });
    },
    thread_send: (args) => answer({ thread: args["thread"], delivery: "new_turn" }),
    thread_close: () => answer({ closed: true, reason: "closed" }),
    thread_interrupt: () => answer({ interrupted: true }),
    thread_list: () => answer({ threads: [] }),
  };
  const tool = new Proxy(real, {
    get: (target, name) => async (args: Readonly<Record<string, unknown>>) => {
      const op = String(name);
      const run: unknown = Reflect.get(target, name);
      if (typeof run !== "function")
        throw new Error(`Unknown tool ${op}. Active tools: read, eval`);
      calls.push({ op, args });
      return run(args);
    },
    has: () => false,
    ownKeys: () => [],
  });
  return { tool, calls };
};

test("an omo thread created through omo's eval tool reads back through thread_read", async () => {
  const { tool, calls } = omoEvalTool();
  const client = connect({ env: testEnv(rig), home: rig.base, tools: tool });
  const created = ok(await client.thread_create({ harness: "omo", name: "ping" }));
  const id = created.thread.thread;

  const read = await client.thread_read({ thread: id, wait_ms: 1000 });

  expect(read).toMatchObject({
    kind: "ok",
    address: `${FIXTURE_DEVICE}/${id}`,
    items: [{ role: "assistant", content: "pong" }],
  });
  expect(calls.map((call) => call.op)).toEqual(["thread_create", "thread_read"]);
  expect(calls[1]?.args).toMatchObject({ thread: `${FIXTURE_DEVICE}/${id}`, wait_ms: 1000 });
});

test("a read through omo's eval tool that answers another thread is refused", async () => {
  const { tool } = omoEvalTool();
  const client = connect({ env: testEnv(rig), home: rig.base, tools: tool });
  const created = ok(await client.thread_create({ harness: "omo", name: "ping" }));
  const other = ok(await client.thread_create({ harness: "omo", name: "pong" }));
  const answering = new Proxy(tool, {
    get: (target, name) =>
      name === "thread_read"
        ? (args: Readonly<Record<string, unknown>>) =>
            target.thread_read({ ...args, thread: other.thread.thread })
        : Reflect.get(target, name),
  });
  const misread = connect({ env: testEnv(rig), home: rig.base, tools: answering });

  expect(await misread.thread_read({ thread: created.thread.thread })).toMatchObject({
    kind: "error",
    error: { code: "device_unavailable" },
  });
});

test("a bound write through omo's eval tool is refused before any call", async () => {
  const { tool, calls } = omoEvalTool();
  const client = connect({ env: testEnv(rig), home: rig.base, tools: tool });
  const created = ok(await client.thread_create({ harness: "omo", name: "ping" }));
  const before = calls.length;

  expect(
    await client.thread_send({ thread: created.thread.thread, message: "again" }),
  ).toMatchObject({
    kind: "error",
    error: { code: "unsupported", details: { reason: "identity_unbound" } },
  });
  expect(calls.slice(before)).toEqual([]);
});
