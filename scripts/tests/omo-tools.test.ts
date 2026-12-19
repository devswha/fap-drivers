import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { connect, type ThreadTools, type ToolAnswer } from "../sdk.ts";
import { isToolsPointer, loadPointers } from "../src/device/pointers.ts";
import { clientFor, ok, quiet, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

type Call = { readonly op: string; readonly args: Readonly<Record<string, unknown>> };

// Stands in for an eval cell's thread tools: an in-memory map of threads, every call recorded,
// each answer shaped as the tools answer (`details.result`).
const fakeTools = (): { readonly tools: ThreadTools; readonly calls: Call[] } => {
  const calls: Call[] = [];
  const threads = new Map<string, { name: string; device: string }>();
  const answer = (result: Record<string, unknown>): ToolAnswer => ({ details: { result } });
  const record =
    (op: string, reply: (args: Readonly<Record<string, unknown>>) => Record<string, unknown>) =>
    async (args: Readonly<Record<string, unknown>>): Promise<ToolAnswer> => {
      calls.push({ op, args });
      return answer({ kind: "ok", ...reply(args) });
    };
  const tools: ThreadTools = {
    thread_create: record("thread_create", (args) => {
      const thread = `th-${threads.size + 1}`;
      const device = typeof args["device"] === "string" ? args["device"] : "this";
      const name = typeof args["name"] === "string" ? args["name"] : thread;
      threads.set(thread, { name, device });
      return {
        thread: { thread, name: args["name"], status: "running", device },
        prompt: { turn_id: "t0001", delivery: "new_turn" },
      };
    }),
    thread_send: record("thread_send", (args) => ({
      thread: args["thread"],
      turn_id: "t0002",
      delivery: "new_turn",
    })),
    thread_read: record("thread_read", () => ({
      items: [{ role: "assistant", content: "pong", seq: 4 }],
      truncated: false,
      wait: { waited_ms: 12, ended: true },
    })),
    thread_interrupt: record("thread_interrupt", () => ({ interrupted: true, turn_id: "t0002" })),
    thread_close: record("thread_close", (args) => {
      threads.delete(String(args["thread"]));
      return { closed: true, reason: "closed" };
    }),
    thread_list: record("thread_list", () => ({
      threads: [...threads].map(([thread, view]) => ({ thread, ...view, status: "idle" })),
    })),
  };
  return { tools, calls };
};

const pointers = () => loadPointers(join(rig.base, "state"));

test("an omo thread on a device is created through the caller's thread tools", async () => {
  const { tools, calls } = fakeTools();
  const client = connect({ env: testEnv(rig), home: rig.base, tools });

  const created = ok(
    await client.device("far-box").thread_create({ harness: "omo", name: "afar", prompt: "hi" }),
  );

  expect(created).toMatchObject({
    transport: "tools",
    device: "far-box",
    thread: { thread: "th-1", harness: "omo", device: "far-box" },
    monitor: { type: "rpc", target: "th-1" },
    prompt: { transport: "tools", turn_id: "t0001", delivery: "new_turn" },
  });
  expect(calls[0]?.args).toMatchObject({ device: "far-box", name: "afar", prompt: "hi" });
  expect(calls[0]?.args["idempotency_key"]).toBeString();
  const stored = await pointers();
  expect(stored.map((pointer) => [isToolsPointer(pointer), pointer.thread])).toEqual([
    [true, "th-1"],
  ]);
});

test("every later call on that thread goes to the matching tool, and close drops the pointer", async () => {
  const { tools, calls } = fakeTools();
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  ok(await client.device("far-box").thread_create({ harness: "omo", name: "afar" }));

  const sent = ok(await client.thread_send({ thread: "afar", message: "again" }));
  const read = ok(await client.thread_read({ thread: "far-box/th-1", wait_ms: 30_000 }));
  const stopped = ok(await client.thread_interrupt({ thread: "afar" }));
  const listed = ok(await client.thread_list());
  const closed = ok(await client.thread_close({ thread: "afar" }));

  expect(sent).toMatchObject({ transport: "tools", thread: "th-1", turn_id: "t0002" });
  expect(read).toMatchObject({ transport: "tools", items: [{ content: "pong" }] });
  expect(stopped).toMatchObject({ transport: "tools", interrupted: true });
  expect(listed.threads).toEqual([
    expect.objectContaining({ thread: "far-box/th-1", device: "far-box", status: "idle" }),
  ]);
  expect(closed).toMatchObject({ transport: "tools", closed: true, reason: "closed" });
  const forwarded = calls.filter(
    (call) => call.op !== "thread_create" && call.op !== "thread_list",
  );
  expect(forwarded.map((call) => [call.op, call.args["thread"]])).toEqual([
    ["thread_send", "th-1"],
    ["thread_read", "th-1"],
    ["thread_interrupt", "th-1"],
    ["thread_close", "th-1"],
  ]);
  expect(forwarded[1]?.args["wait_ms"]).toBe(30_000);
  expect(await pointers()).toEqual([]);
});

test("an omo thread of the thread tools has no event stream here and says what to watch", async () => {
  const { tools } = fakeTools();
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  ok(await client.thread_create({ harness: "omo", name: "near" }));

  const refusal = await (async () => {
    try {
      for await (const _ of client.events({ thread: "near" })) return undefined;
      return undefined;
    } catch (error) {
      return error;
    }
  })();

  expect(String(refusal)).toContain("no event stream");
  expect(JSON.stringify(Reflect.get(Object(refusal), "body"))).toContain("tool.monitor");
});

test("a client without the thread tools refuses a call on their thread and says how to pass them", async () => {
  const { tools } = fakeTools();
  ok(
    await connect({ env: testEnv(rig), home: rig.base, tools }).thread_create({
      harness: "omo",
      name: "near",
    }),
  );

  const refused = await clientFor(rig).thread_send({ thread: "near", message: "hello" });

  expect(refused).toMatchObject({ kind: "error", error: { code: "unsupported" } });
  expect(refused.kind === "error" ? refused.error.next_action : "").toContain("connect({ tools })");
});

test("a relay thread's receipt says it is reached through the omo CLI", async () => {
  const client = clientFor(rig);

  const created = ok(await client.device("box").thread_create({ harness: "relayed", prompt: "a" }));
  if (!("prompt" in created) || created.prompt === undefined) throw new Error("no receipt");
  await quiet(client, created.thread.thread);

  expect(created.prompt).toMatchObject({ transport: "cli", turn_id: "t0001" });
}, 60_000);
