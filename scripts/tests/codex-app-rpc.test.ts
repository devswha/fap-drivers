import { expect, test } from "bun:test";
import { kit } from "../src/driver-kit/kit.ts";
import type { Frame, RpcSpec } from "../src/driver-kit/specs.ts";
import { scriptedChild } from "./support/scripted-rpc.ts";
import {
  THREAD,
  TURN,
  input,
  context,
  open,
  reply,
  completed,
  opening,
  ioWith,
  methodsSent,
  answered,
} from "./support/fake-codex-app-child.ts";

test("an interrupt asked for before codex names the turn is sent once it does, with its own id", async () => {
  const stop = new AbortController();
  const started = Promise.withResolvers<Frame>();
  const child = scriptedChild((frame, out) => {
    if (opening(frame, out)) return;
    if (frame["method"] === "turn/start") {
      started.resolve(frame);
      stop.abort();
    }
    if (frame["method"] === "turn/interrupt") {
      out(reply(frame, {}));
      out(completed("interrupted"));
    }
  });
  const running = open({ kind: "own" }).run(input, ioWith(child, { interrupted: stop.signal }));
  const start = await started.promise;
  const before = methodsSent(child).includes("turn/interrupt");
  child.out(reply(start, { turn: { id: TURN, status: "inProgress", items: [] } }));

  const outcome = await running;
  const interrupt = child.sent.find((frame) => frame["method"] === "turn/interrupt");

  expect(before).toBe(false);
  expect(interrupt?.["params"]).toEqual({ threadId: THREAD, turnId: TURN });
  expect(interrupt?.["id"]).not.toBe(start["id"]);
  expect(outcome.status).toBe("interrupted");
});

test("a server that refuses initialize ends the turn with its text and the child is let go", async () => {
  const child = scriptedChild((frame, out) => {
    if (frame["method"] === "initialize")
      out({ id: frame["id"], error: { code: -32600, message: "unsupported client" } });
  });

  const outcome = await open({ kind: "own" }).run(input, ioWith(child));

  expect(outcome).toMatchObject({ status: "error" });
  expect(outcome.error).toContain("unsupported client");
  expect(methodsSent(child)).toEqual(["initialize"]);
});

test("a stateless rpc driver still has its steer offered while the turn runs", async () => {
  const offered = Promise.withResolvers<"applied" | "refused">();
  const child = scriptedChild((frame, out) => {
    if (frame["type"] === "hello") out({ type: "ready" });
    if (frame["type"] === "steer") {
      out({ type: "steered", id: frame["id"] });
      out({ type: "done" });
    }
  });
  const spec: RpcSpec<void> = {
    id: "stateless",
    contract_version: 1,
    label: "stateless",
    capabilities: {
      ...context().env,
      steer: true,
      resume: false,
      fork: false,
      structured_output: "prompted",
      usage: "none",
      presets: ["full-access"],
      reasoning: [],
      handover: "index",
      models: "free",
      placement: "local",
    },
    locate: () => "x",
    command: () => ({ argv: [], env: {} }),
    ready: () => ({ probe: { type: "hello" }, read: (frame) => frame["type"] === "ready" }),
    init: () => undefined,
    prompt: () => ({ send: { type: "prompt" } }),
    steer: (message) => ({
      send: { type: "steer", id: message.id },
      ack: (frame) =>
        frame["type"] === "steered" && frame["id"] === message.id ? "applied" : undefined,
    }),
    abort: () => ({ type: "abort" }),
    reduce: (state) => [state, []],
    session: () => undefined,
    settled: (_state, frame) => frame["type"] === "done",
    finish: () => Promise.resolve({ status: "success", response: "" }),
  };
  const steers = (async function* () {
    await child.wrote("prompt");
    yield {
      id: "s1",
      text: "x",
      ack: () => offered.resolve("applied"),
      refuse: () => offered.resolve("refused"),
      unknown: () => offered.resolve("refused"),
    };
  })();

  await kit.rpcDriver(spec).open(context()).run(input, ioWith(child, { steers }));

  expect(await offered.promise).toBe("applied");
});

test("a child that ends before an asked-for interrupt could be sent is not reported as interrupted", async () => {
  const stop = new AbortController();
  const started = Promise.withResolvers<void>();
  const child = scriptedChild((frame, out) => {
    if (opening(frame, out)) return;
    if (frame["method"] !== "turn/start") return;
    stop.abort();
    started.resolve();
  });
  const running = open({ kind: "own" }).run(input, ioWith(child, { interrupted: stop.signal }));
  await started.promise;
  child.handle.stdin?.end();

  const outcome = await running;

  expect(outcome.status).toBe("error");
  expect(outcome.error).toContain("interrupt was never sent");
  expect(methodsSent(child)).not.toContain("turn/interrupt");
});

test("an interrupt codex refuses does not make a turn it then completes interrupted", async () => {
  const stop = new AbortController();
  const child = scriptedChild((frame, out) => {
    if (opening(frame, out)) return;
    if (frame["method"] === "turn/start") {
      out(reply(frame, { turn: { id: TURN, status: "inProgress", items: [] } }));
      stop.abort();
    }
    if (frame["method"] === "turn/interrupt") {
      out({ id: frame["id"], error: { code: -32600, message: "turn already finishing" } });
      out(answered("done anyway"));
      out(completed("completed"));
    }
  });

  const outcome = await open({ kind: "own" }).run(
    input,
    ioWith(child, { interrupted: stop.signal }),
  );

  expect(outcome).toMatchObject({ status: "success", response: "done anyway" });
});
