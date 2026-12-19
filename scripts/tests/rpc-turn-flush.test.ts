import { expect, test } from "bun:test";
import { isRecord } from "../src/core/disk/files.ts";
import type { ChildHandle, ThreadContext, TurnInput } from "../src/driver-kit/contract.ts";
import { rpcDriver } from "../src/driver-kit/rpc.ts";
import { startRpcChild } from "../src/driver-kit/rpc-child.ts";
import type { Frame, RpcSpec } from "../src/driver-kit/specs.ts";
import { ioFor, manualClock, scriptedChild } from "./support/scripted-rpc.ts";

// The driver's two hooks into a child's masked stream: it tells the child a new turn begins
// before that turn's prompt (never otherwise), and at each turn's end it has what the masking
// still holds written and folded into that turn before the turn's outcome is taken.

const THREAD: ThreadContext = {
  thread: "th-flush",
  binary: "harness",
  cwd: "/work",
  model: "m1",
  preset: "read-only",
  add_dirs: [],
  extra_args: [],
  env: {},
  hide: [],
};

const turn = (turn_id: string): TurnInput => ({ turn_id, message: "go", model: "m1" });

type State = { readonly flushed: number };

const spec: RpcSpec<State> = {
  id: "flush",
  contract_version: 1,
  label: "Flush",
  capabilities: {
    steer: false,
    resume: false,
    fork: false,
    structured_output: "prompted",
    usage: "none",
    presets: ["read-only"],
    reasoning: [],
    handover: "index",
    models: "free",
    placement: "local",
  },
  locate: () => "harness",
  command: () => ({ argv: [], env: {} }),
  ready: () => ({ probe: { type: "hello" }, read: (frame) => frame["type"] === "ready" }),
  init: () => ({ flushed: 0 }),
  session: () => undefined,
  prompt: (_turn, id) => ({ send: { type: "prompt", id } }),
  abort: () => undefined,
  reduce: (state, frame) =>
    frame["type"] === "flushed" ? [{ flushed: state.flushed + 1 }, []] : [state, []],
  settled: (_state, frame) => frame["type"] === "done",
  finish: (state) => Promise.resolve({ status: "success", response: `flushed ${state.flushed}` }),
};

test("the driver marks each new turn before its prompt and waits for its turn-end flush to fold", async () => {
  const order: string[] = [];
  let written = 0;
  const child = scriptedChild((frame: Frame, out: (frame: Frame) => void) => {
    const send = (reply: Frame): void => {
      written += 1;
      out(reply);
    };
    if (frame["type"] === "hello") send({ type: "ready" });
    if (frame["type"] === "prompt") send({ type: "done" });
  });
  const stdin = child.handle.stdin;
  const handle: ChildHandle = {
    ...child.handle,
    stdin:
      stdin === undefined
        ? undefined
        : {
            write: (text) => {
              const frame: unknown = JSON.parse(text);
              order.push(isRecord(frame) ? String(frame["type"]) : "?");
              stdin.write(text);
            },
            end: () => {
              stdin.end();
            },
          },
    turn: () => {
      order.push("turn");
    },
    // The held line is written only after a turn of the event loop: a driver that did not wait
    // for it would take the turn's outcome first.
    flush: async () => {
      order.push("flush");
      written += 1;
      setImmediate(() => {
        child.out({ type: "flushed" });
      });
      return written;
    },
  };
  const conversation = rpcDriver(spec, manualClock().clock).open(THREAD);
  const first = await conversation.run(turn("t1"), ioFor(handle, []));
  const second = await conversation.run(turn("t2"), ioFor(handle, []));
  await conversation.close();
  expect({
    order,
    first: first.response,
    second: second.response,
  }).toEqual({
    order: ["hello", "turn", "prompt", "flush", "turn", "prompt", "flush"],
    first: "flushed 1",
    second: "flushed 1",
  });
});

for (const last of ["", "diagnostic", '{"type":"flushed"}']) {
  test(`flush reaches all waiters after consuming ${JSON.stringify(last)} on a live child`, async () => {
    const release = Promise.withResolvers<void>();
    const consumed = Promise.withResolvers<void>();
    const exit = Promise.withResolvers<void>();
    async function* lines() {
      await release.promise;
      yield last;
      consumed.resolve();
      await exit.promise;
    }
    const child = startRpcChild(
      {
        pid: 0,
        stdin: undefined,
        lines: lines(),
        exited: exit.promise.then(() => ({ code: 0, signal: null })),
        stderr: async () => "",
        flush: async () => 1,
      },
      { model: "test", reasoning: undefined },
    );
    const order: string[] = [];
    child.listen(() => order.push("frame"));
    const flushed = Promise.all([child.flush(), child.flush()]).then(() => order.push("flushed"));
    try {
      release.resolve();
      await consumed.promise;
      // Let the callbacks queued by that read run, without supplying another line or exit.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(child.alive()).toBe(true);
      expect(order).toEqual(last.startsWith("{") ? ["frame", "flushed"] : ["flushed"]);
    } finally {
      exit.resolve();
      await flushed;
    }
  });
}
