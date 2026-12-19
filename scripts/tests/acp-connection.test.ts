import { expect, test } from "bun:test";
import type { Json } from "../src/core/disk/files.ts";
import type { Frame } from "../src/driver-kit/specs.ts";
import { openConnection, type Served } from "../src/wire/acp/connection.ts";
import { ACP_ERRORS, AcpError, readFrames, RpcRefusal } from "../src/wire/acp/jsonrpc.ts";

// One side of a JSON-RPC conversation over a scripted peer: `push` hands it a frame as the peer's
// line would, `written` is every frame it wrote, and `next` waits for the next one it writes.
const rig = (
  serve: Served = () => Promise.resolve({}),
  notified = (_m: string, _p: Json) => {},
) => {
  const inbox: Frame[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  async function* frames(): AsyncGenerator<Frame> {
    for (;;) {
      const frame = inbox.shift();
      if (frame !== undefined) {
        yield frame;
        continue;
      }
      if (ended) return;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  const written: Frame[] = [];
  const waiting: ((frame: Frame) => void)[] = [];
  const connection = openConnection({
    frames: frames(),
    write: (frame) => {
      const waiter = waiting.shift();
      if (waiter === undefined) written.push(frame);
      else waiter(frame);
    },
    serve,
    notified,
  });
  return {
    connection,
    push: (frame: Frame) => {
      inbox.push(frame);
      wake?.();
    },
    end: () => {
      ended = true;
      wake?.();
    },
    next: (): Promise<Frame> => {
      const frame = written.shift();
      return frame === undefined
        ? new Promise((resolve) => waiting.push(resolve))
        : Promise.resolve(frame);
    },
  };
};

test("a served request is answered under the id it came with", async () => {
  const side = rig((method, params) => Promise.resolve({ method, echoed: params }));
  side.push({ jsonrpc: "2.0", id: 7, method: "session/new", params: { cwd: "/work" } });
  expect(await side.next()).toEqual({
    jsonrpc: "2.0",
    id: 7,
    result: { method: "session/new", echoed: { cwd: "/work" } },
  });
  side.push({ jsonrpc: "2.0", id: "a", method: "x", params: {} });
  expect((await side.next())["id"]).toBe("a");
});

test("a refusal keeps its code, message and data; any other failure is an internal error", async () => {
  const side = rig((method) =>
    method === "initialize"
      ? Promise.reject(
          new RpcRefusal(ACP_ERRORS.unsupported_version, "no", { requested: 0, supported: [1, 2] }),
        )
      : Promise.reject(new Error("broke")),
  );
  side.push({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  expect(await side.next()).toEqual({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32022, message: "no", data: { requested: 0, supported: [1, 2] } },
  });
  side.push({ jsonrpc: "2.0", id: 2, method: "other", params: {} });
  expect(await side.next()).toEqual({
    jsonrpc: "2.0",
    id: 2,
    error: { code: ACP_ERRORS.internal_error, message: "broke" },
  });
});

test("$/cancel_request aborts the served request, which is answered -32800", async () => {
  let aborted = false;
  const side = rig(
    (_method, _params, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("stopped"));
        });
      }),
  );
  side.push({ jsonrpc: "2.0", id: 3, method: "session/prompt", params: {} });
  side.push({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: 3 } });
  expect(await side.next()).toEqual({
    jsonrpc: "2.0",
    id: 3,
    error: { code: ACP_ERRORS.request_cancelled, message: "The request was cancelled." },
  });
  expect(aborted).toBe(true);
});

test("a request of its own resolves with the result, or rejects with the peer's error", async () => {
  const side = rig();
  const asked = side.connection.request("session/request_permission", { a: 1 });
  const sent = await side.next();
  expect(sent).toMatchObject({
    jsonrpc: "2.0",
    method: "session/request_permission",
    params: { a: 1 },
  });
  side.push({ jsonrpc: "2.0", id: sent["id"], result: { outcome: { outcome: "cancelled" } } });
  expect(await asked).toEqual({ outcome: { outcome: "cancelled" } });

  const refused = side.connection.request("elicitation/create", {});
  const second = await side.next();
  expect(second["id"]).not.toBe(sent["id"]);
  side.push({ jsonrpc: "2.0", id: second["id"], error: { code: -32601, message: "nope" } });
  const error: unknown = await refused.catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(AcpError);
  expect(error instanceof AcpError ? error.code : undefined).toBe(-32601);
});

test("withdrawing a request of its own sends $/cancel_request with its id", async () => {
  const side = rig();
  const controller = new AbortController();
  const asked = side.connection.request("session/request_permission", {}, controller.signal);
  const sent = await side.next();
  controller.abort();
  expect(await side.next()).toEqual({
    jsonrpc: "2.0",
    method: "$/cancel_request",
    params: { requestId: sent["id"] },
  });
  expect(
    await asked.then(
      () => "resolved",
      () => "rejected",
    ),
  ).toBe("rejected");
});

test("a notification reaches its listener, and the end of input settles everything", async () => {
  const heard: [string, Json][] = [];
  let served: AbortSignal | undefined;
  const side = rig(
    (_method, _params, signal) => {
      served = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("stopped")));
      });
    },
    (method, params) => heard.push([method, params]),
  );
  side.push({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s" } });
  side.push({ jsonrpc: "2.0", id: 9, method: "session/prompt", params: {} });
  const pending = side.connection.request("elicitation/create", {}).then(
    () => "resolved",
    () => "rejected",
  );
  await side.next();
  side.end();
  await side.connection.closed;
  expect(heard).toEqual([["session/cancel", { sessionId: "s" }]]);
  expect(served?.aborted).toBe(true);
  expect(await pending).toBe("rejected");
});

test("a frame whose method is not a string is answered -32600", async () => {
  const side = rig();
  side.push({ jsonrpc: "2.0", id: 4, method: 7, params: {} });
  expect(await side.next()).toEqual({
    jsonrpc: "2.0",
    id: 4,
    error: { code: ACP_ERRORS.invalid_request, message: "method must be a string." },
  });
});

test("the connection closes only after the requests it was serving have answered", async () => {
  const { promise: finish, resolve } = Promise.withResolvers<void>();
  let answered = false;
  const side = rig(async () => {
    await finish;
    answered = true;
    return {};
  });
  side.push({ jsonrpc: "2.0", id: 5, method: "session/prompt", params: {} });
  await Bun.sleep(0);
  side.end();
  let closed = false;
  void side.connection.closed.then(() => (closed = true));
  await Bun.sleep(0);
  expect(closed).toBe(false);
  resolve();
  await side.connection.closed;
  expect(answered).toBe(true);
});

test("a stop signal ends the connection as the end of its input does", async () => {
  const stop = new AbortController();
  const connection = openConnection({
    frames: {
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<Frame>>(() => {}) }),
    },
    write: () => {},
    serve: () => Promise.resolve({}),
    notified: () => {},
    stop: stop.signal,
  });
  stop.abort();
  await connection.closed;
});

test("readFrames yields one object per line and skips what is not one", async () => {
  const bytes = new TextEncoder().encode('{"id":1}\nnot json\n[1]\n{"id"');
  const tail = new TextEncoder().encode(':2}\n\n{"id":3}');
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.enqueue(tail);
      controller.close();
    },
  });
  const read: Frame[] = [];
  const invalid: string[] = [];
  for await (const frame of readFrames(stream, (line) => invalid.push(line))) read.push(frame);
  expect(read).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
  expect(invalid).toEqual(["not json", "[1]"]);
});
