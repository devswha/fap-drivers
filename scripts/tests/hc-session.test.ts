import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { connectHc, HcRpcError } from "../hc.ts";
import { decoder, encode, type Frame } from "../src/core/fleet/hc-frames.ts";
import { socketFixture } from "./support/socket-fixture.ts";

const terminal = {
  address: "t7",
  labels: { "fap.thread": "thread", "fap.instance": "original" },
  argv: ["cat"],
  cwd: "/tmp",
  state: "live",
  created_ms: 123,
  pid: 777,
  screen: "normal",
  cols: 80,
  rows: 24,
};
const attach = { terminal: "t7", cols: 80, rows: 24 };
const attached = (channel: number) => ({
  channel,
  terminal,
  automatic_input: true,
  resize_notifications: true,
});
const answer = (id: number, result: unknown) =>
  encode(0, 0, Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, result })));
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const release of cleanup.splice(0).reverse()) release();
});

// Drive both sides of one private socket without starting a core or using the caller's home.
async function peer(options: Parameters<typeof connectHc>[1] = {}, features = ["automatic_input"]) {
  const dir = socketFixture();
  const path = join(dir, "hc.sock");
  const connected = Promise.withResolvers<Socket>();
  const server = createServer((socket) => connected.resolve(socket));
  cleanup.push(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  const opening = connectHc(path, options);
  const socket = await connected.promise;
  cleanup.push(() => socket.destroy());
  const frames: Frame[] = [];
  let wake = Promise.withResolvers<void>();
  const parse = decoder((frame) => {
    frames.push(frame);
    wake.resolve();
  });
  let hello = "";
  const onHello = (bytes: Buffer) => {
    hello += bytes.toString();
    if (!hello.includes("\n")) return;
    socket.off("data", onHello);
    socket.on("data", parse);
    const result = {
      generation: 1,
      framed: true,
      version: "0.1.23",
      core: { id: "a", name: "test" },
      features,
      methods: [
        "terminal.get",
        "terminal.list",
        "terminal.read",
        "events.subscribe",
        "terminal.attach",
      ],
    };
    socket.write('{"jsonrpc":"2.0","id":');
    socket.write('0,"result":' + JSON.stringify(result) + "}\n");
  };
  socket.on("data", onHello);
  const client = await opening;
  cleanup.push(client.close);
  expect(JSON.parse(hello)).toMatchObject({
    id: 0,
    method: "hello",
    params: { framed: true, generation: 1 },
  });
  const next = async () => {
    if (!frames.length) {
      await wake.promise;
      wake = Promise.withResolvers<void>();
    }
    const frame = frames.shift();
    if (!frame) throw new Error("missing frame");
    if (frames.length === 0) wake = Promise.withResolvers<void>();
    return frame;
  };
  const rpc = async (method: string, id: number) => {
    const frame = await next();
    expect([frame.channel, frame.kind]).toEqual([0, 0]);
    const cmd: unknown = JSON.parse(frame.bytes.toString());
    expect(cmd).toMatchObject({ id, method });
    return cmd;
  };
  return { client, socket, next, rpc };
}

test("split and coalesced frames preserve binary data, empty CLOSE and channel numbers", () => {
  const frames: Frame[] = [];
  const read = decoder((frame) => frames.push(frame));
  const data = Buffer.from([1, 1, 0, 0, 0, 3, 0, 0, 0, 255, 0, 128, 1, 1, 0, 0, 2, 0, 0, 0, 0]);
  for (const byte of data) read(Buffer.from([byte]));
  expect(frames).toEqual([
    { channel: 257, kind: 0, bytes: Buffer.from([255, 0, 128]) },
    { channel: 257, kind: 2, bytes: Buffer.alloc(0) },
  ]);
  expect(() => read(Buffer.from([0, 0, 0, 0, 0, 1, 0, 0, 1]))).toThrow("16 MiB");
});

test("multiplexes out of order replies, keeps hc errors and rejects malformed results", async () => {
  const { client, socket, rpc } = await peer();
  const first = client.call("terminal.get", { terminal: "t7" });
  const second = client.call("terminal.get", { terminal: "t8" });
  await rpc("terminal.get", 1);
  await rpc("terminal.get", 2);
  const refusal = encode(
    0,
    0,
    Buffer.from(
      JSON.stringify({
        id: 1,
        error: { code: -32000, message: "gone", data: { kind: "not_found" } },
      }),
    ),
  );
  const rejected = expect(first).rejects.toBeInstanceOf(HcRpcError);
  socket.write(Buffer.concat([answer(2, { ...terminal, address: "t8" }), refusal]));
  expect((await second).address).toBe("t8");
  await rejected;
  const bad = client.call("terminal.list", {});
  await rpc("terminal.list", 3);
  socket.write(answer(3, { terminals: [{}], hidden_finished: 0, machines: [] }));
  await expect(bad).rejects.toThrow("Malformed hc result");
  await expect(client.call("terminal.kill", { terminal: "t8" })).rejects.toThrow("Unsupported");
});

test("an observer receives early paint and resize in order, returns credit on consumption and cannot type", async () => {
  const { client, socket, rpc, next } = await peer();
  const open = client.attach({ ...attach, resize_notifications: true });
  expect(await rpc("terminal.attach", 1)).toMatchObject({ params: { observe: true } });
  const data = Buffer.from("안녕");
  socket.write(
    Buffer.concat([
      encode(5, 3, Buffer.from([80, 0, 24, 0])),
      encode(5, 0, data),
      answer(1, attached(5)),
    ]),
  );
  const view = await open;
  expect(() => view.write("x")).toThrow("read-only");
  expect(() => view.resize(81, 24)).toThrow("read-only");
  expect(() => view.focus(true)).toThrow("read-only");
  const frames = view.frames[Symbol.asyncIterator]();
  expect((await frames.next()).value).toEqual({ kind: "resize", cols: 80, rows: 24 });
  expect((await frames.next()).value).toEqual({ kind: "data", bytes: data });
  const more = frames.next();
  expect(await next()).toMatchObject({ channel: 5, kind: 1, bytes: Buffer.from([6, 0, 0, 0]) });
  socket.write(encode(5, 2, Buffer.from('{"reason":"exited"}')));
  expect((await more).done).toBe(true);
  expect(await view.closed).toEqual({ reason: "exited" });
  await expect(view.handoff({ observe: false, confirm: () => true })).rejects.toThrow("released");
});

test("subscription snapshots precede split UTF-8 event lines, including missed snapshots", async () => {
  const { client, socket, rpc, next } = await peer();
  const open = client.subscribe({ terminal: "t7" });
  expect(await rpc("events.subscribe", 1)).toMatchObject({ params: { terminal: "t7" } });
  const bytes = Buffer.from(
    '{"method":"event","params":{"seq":2,"title":"안"}}\n{"method":"missed","params":{"seq":9,"terminals":[]}}\n',
  );
  const pos = bytes.indexOf("안") + 1;
  socket.write(
    Buffer.concat([
      answer(1, { channel: 4, seq: 1, terminals: [terminal] }),
      encode(4, 0, bytes.subarray(0, pos)),
      encode(4, 0, bytes.subarray(pos)),
    ]),
  );
  const feed = await open;
  expect(feed.snapshot.seq).toBe(1);
  const reader = feed.events;
  expect((await reader.next()).value).toEqual({ method: "event", params: { seq: 2, title: "안" } });
  expect((await reader.next()).value).toEqual({
    method: "missed",
    params: { seq: 9, terminals: [] },
  });
  expect((await next()).kind).toBe(1);
  const close = reader.return(undefined);
  expect(await next()).toMatchObject({ channel: 4, kind: 2 });
  socket.write(encode(4, 2, Buffer.alloc(0)));
  await close;
  await feed.close();
});

test("handoff fences the old writer, checks the target, then attaches by address", async () => {
  const { client, socket, rpc, next } = await peer();
  const opened = client.attach({ ...attach, terminal: "worker", observe: false });
  await rpc("terminal.attach", 1);
  socket.write(answer(1, attached(6)));
  const view = await opened;
  view.write("abc");
  view.answer(Buffer.from("def"));
  view.resize(320, 24);
  expect((await next()).kind).toBe(0);
  expect((await next()).kind).toBe(6);
  expect(await next()).toMatchObject({ kind: 3, bytes: Buffer.from([64, 1, 24, 0]) });
  let confirmed = false;
  const result = view.handoff({
    observe: true,
    confirm: (t) => {
      confirmed = true;
      return t.address === "t7";
    },
  });
  expect(await next()).toMatchObject({ channel: 6, kind: 2 });
  expect(() => view.write("late")).toThrow("closed");
  await expect(view.handoff({ observe: false, confirm: () => true })).rejects.toThrow("released");
  expect(confirmed).toBe(false);
  socket.write(encode(6, 2, Buffer.alloc(0)));
  await rpc("terminal.get", 2);
  socket.write(answer(2, terminal));
  expect(await rpc("terminal.attach", 3)).toMatchObject({
    params: { terminal: "t7", observe: true },
  });
  expect(confirmed).toBe(true);
  socket.write(answer(3, attached(7)));
  expect((await result).observing).toBe(true);
});

test("a replacement between the permission check and attach is released without input", async () => {
  const { client, socket, rpc, next } = await peer();
  const opened = client.attach(attach);
  await rpc("terminal.attach", 1);
  socket.write(answer(1, attached(8)));
  const view = await opened;
  const switched = view.handoff({ observe: false, confirm: () => true });
  await next();
  socket.write(encode(8, 2, Buffer.alloc(0)));
  await rpc("terminal.get", 2);
  socket.write(answer(2, terminal));
  await rpc("terminal.attach", 3);
  socket.write(
    answer(3, { ...attached(9), terminal: { ...terminal, labels: { "fap.instance": "reused" } } }),
  );
  expect(await next()).toMatchObject({ channel: 9, kind: 2 });
  socket.write(encode(9, 2, Buffer.alloc(0)));
  await expect(switched).rejects.toThrow("changed");
});

test("an abort settles readers and pending requests and never reconnects", async () => {
  const stop = new AbortController();
  const { client, socket, rpc } = await peer({ signal: stop.signal });
  const opened = client.attach(attach);
  await rpc("terminal.attach", 1);
  socket.write(answer(1, attached(1)));
  const view = await opened;
  const pending = client.call("terminal.get", { terminal: "t7" });
  const read = view.frames[Symbol.asyncIterator]().next();
  await rpc("terminal.get", 2);
  stop.abort();
  await expect(pending).rejects.toThrow("aborted");
  await expect(read).rejects.toThrow("aborted");
  await expect(client.call("terminal.list", {})).rejects.toThrow("closed");
});

test("a fresh thread reference only exposes an observer and stale labels never attach", async () => {
  const { client, socket, rpc, next } = await peer();
  const thread = Bun.randomUUIDv7();
  const instance = Bun.randomUUIDv7();
  const view = {
    thread,
    terminal_ref: {
      provider: "herdr-core",
      terminal_id: "t7",
      instance_id: instance,
      ownership: "owned" as const,
    },
  };
  const live = { ...terminal, labels: { "fap.thread": thread, "fap.instance": instance } };
  await expect(client.observeThread({ thread })).rejects.toThrow("reference");
  const stale = client.observeThread(view);
  await rpc("terminal.get", 1);
  socket.write(answer(1, terminal));
  await expect(stale).rejects.toThrow("Stale");
  const opening = client.observeThread(view);
  await rpc("terminal.get", 2);
  socket.write(answer(2, live));
  expect(await rpc("terminal.attach", 3)).toMatchObject({
    params: { terminal: "t7", observe: true, resize_notifications: true },
  });
  socket.write(answer(3, { ...attached(11), terminal: live }));
  const watch = await opening;
  expect("write" in watch).toBe(false);
  expect("handoff" in watch).toBe(false);
  const closing = watch.close();
  expect(await next()).toMatchObject({ channel: 11, kind: 2 });
  socket.write(encode(11, 2, Buffer.alloc(0)));
  await closing;
});

test("an unconfirmed handoff sends no second attach and leaves the connection usable", async () => {
  const { client, socket, rpc, next } = await peer();
  const opened = client.attach(attach);
  await rpc("terminal.attach", 1);
  socket.write(answer(1, attached(6)));
  const view = await opened;
  const denied = view.handoff({ observe: false, confirm: () => false });
  await next();
  socket.write(encode(6, 2, Buffer.alloc(0)));
  await rpc("terminal.get", 2);
  socket.write(answer(2, terminal));
  await expect(denied).rejects.toThrow("not confirmed");
  const live = client.call("terminal.get", { terminal: "t7" });
  await rpc("terminal.get", 3);
  socket.write(answer(3, terminal));
  expect(await live).toMatchObject({ state: "live" });
});

test("short-lived requests can time out without losing another response or replaying", async () => {
  const { client, socket, rpc } = await peer();
  const first = client.call("terminal.get", { terminal: "t7" }, 15);
  const expected = expect(first).rejects.toThrow("timed out");
  await rpc("terminal.get", 1);
  await expected;
  const other = client.call("terminal.get", { terminal: "t8" });
  await rpc("terminal.get", 2);
  socket.write(Buffer.concat([answer(1, terminal), answer(2, { ...terminal, address: "t8" })]));
  expect((await other).address).toBe("t8");
});

test("automatic input requires both feature confirmations", async () => {
  const { client, socket, rpc, next } = await peer({}, []);
  const opened = client.attach({ ...attach, observe: false });
  await rpc("terminal.attach", 1);
  socket.write(answer(1, attached(3)));
  const writer = await opened;
  writer.answer(Buffer.from("abc"));
  expect(await next()).toMatchObject({ channel: 3, kind: 0, bytes: Buffer.from("abc") });
});

test("handoff re-attaches with the current terminal dimensions reported by terminal.get", async () => {
  const { client, socket, rpc, next } = await peer();
  const opened = client.attach({ ...attach, observe: true });
  await rpc("terminal.attach", 1);
  socket.write(answer(1, attached(11)));
  const view = await opened;

  const resized = { ...terminal, cols: 132, rows: 42 };
  const switching = view.handoff({ observe: false, confirm: () => true });
  expect(await next()).toMatchObject({ channel: 11, kind: 2 });
  socket.write(encode(11, 2, Buffer.alloc(0)));
  await rpc("terminal.get", 2);
  socket.write(answer(2, resized));
  expect(await rpc("terminal.attach", 3)).toMatchObject({
    params: { terminal: "t7", cols: 132, rows: 42, observe: false },
  });
  socket.write(answer(3, { ...attached(12), terminal: resized }));
  const writer = await switching;
  expect(writer.result.terminal.cols).toBe(132);
  expect(writer.result.terminal.rows).toBe(42);
  client.close();
});

test("stream RPC refusal drains orphaned early frames without breaking later attaches", async () => {
  const { client, socket, rpc } = await peer();
  const failed = client.attach(attach);
  await rpc("terminal.attach", 1);
  socket.write(
    Buffer.concat([
      encode(21, 0, Buffer.from("orphan")),
      encode(
        0,
        0,
        Buffer.from(
          JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "denied" } }),
        ),
      ),
    ]),
  );
  await expect(failed).rejects.toThrow(HcRpcError);

  const ok = client.attach(attach);
  await rpc("terminal.attach", 2);
  socket.write(answer(2, attached(21)));
  const view = await ok;
  const reader = view.frames[Symbol.asyncIterator]();
  socket.write(encode(21, 0, Buffer.from("fresh")));
  expect((await reader.next()).value).toEqual({ kind: "data", bytes: Buffer.from("fresh") });
  client.close();
});
