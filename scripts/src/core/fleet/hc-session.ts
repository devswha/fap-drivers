import { createConnection } from "node:net";
import { isRecord, type Json } from "../disk/files.ts";
import { HcChannel } from "./hc-channel.ts";
import { CLOSE, DATA, decoder, encode, type Frame, type Send } from "./hc-frames.ts";
import { hcReplyError, HcRpcError, type HcRpcOptions } from "./hc-rpc.ts";
import { checks, type HcMethods, type HelloResult } from "./hc-types.ts";

export type Reply = { result: Json; channel?: HcChannel };
type Pending = {
  resolve: (reply: Reply) => void;
  reject: (error: Error) => void;
  stream: boolean;
  timer: ReturnType<typeof setTimeout>;
};

const record = (bytes: Buffer): Json => {
  const value: unknown = JSON.parse(bytes.toString("utf8"));
  if (!isRecord(value)) throw new Error("Expected an hc object");
  return value;
};

function resultOf(msg: Json): Json {
  const err = hcReplyError(msg["error"], "hc refused the request");
  if (err) throw err;
  const result = msg["result"];
  if (!isRecord(result)) throw new Error("Malformed hc result");
  return result;
}

export function isHcResult<M extends keyof HcMethods>(
  method: M,
  value: unknown,
): value is HcMethods[M]["result"] {
  return checks[method](value);
}
function handshake(msg: Json): HelloResult {
  const result = resultOf(msg);
  if (msg["id"] !== 0 || !isHcResult("hello", result) || result.generation !== 1 || !result.framed)
    throw new Error("Expected a framed generation 1 hc hello");
  return result;
}

// One explicit local endpoint per session. No redial or replay: after a
// disconnect a write may already have reached the program.
export async function openSession(socketPath: string, options: HcRpcOptions) {
  const { signal, timeoutMs = 10_000 } = options;
  signal?.throwIfAborted();
  if (typeof socketPath !== "string" || !socketPath)
    throw new Error("An hc socket path is required");
  const socket = createConnection(socketPath);
  const hello = Promise.withResolvers<HelloResult>();
  let plain: Buffer | undefined = Buffer.alloc(0);
  let ended = false;
  let next = 1;
  const pending = new Map<number, Pending>();
  const channels = new Map<number, HcChannel>();
  // A first paint or event can precede the reply that assigns its channel.
  const early: Frame[] = [];
  let heldBytes = 0;
  const stop = (error: Error) => {
    if (ended) return;
    ended = true;
    clearTimeout(helloTimer);
    signal?.removeEventListener("abort", abort);
    socket.destroy();
    hello.reject(error);
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(error);
    }
    pending.clear();
    for (const channel of channels.values()) channel.finish({ reason: "connection_lost" }, error);
    channels.clear();
    early.length = 0;
  };
  const abort = () => stop(new DOMException("hc session aborted", "AbortError"));
  const helloTimer = setTimeout(() => stop(new Error("hc hello timed out")), timeoutMs);
  const send: Send = (id, kind, payload) => {
    if (ended) throw new Error("hc session is closed");
    socket.write(encode(id, kind, payload));
  };
  const deliver = (channel: HcChannel, frame: Frame) => {
    if (frame.kind !== CLOSE) {
      channel.receive(frame);
      return;
    }
    const reason = frame.bytes.length ? record(frame.bytes) : null;
    channels.delete(frame.channel);
    channel.finish(reason);
  };
  const register = (result: Json) => {
    const id = result["channel"];
    if (
      typeof id !== "number" ||
      !Number.isInteger(id) ||
      id <= 0 ||
      id > 0xffffffff ||
      channels.has(id)
    )
      throw new Error("Invalid or repeated hc channel");
    const channel = new HcChannel(id, send, timeoutMs, () =>
      stop(new Error("hc detach timed out")),
    );
    channels.set(id, channel);
    let keep = 0;
    for (const frame of early) {
      if (frame.channel === id) {
        heldBytes -= frame.bytes.length;
        deliver(channel, frame);
      } else early[keep++] = frame;
    }
    early.length = keep;
    return channel;
  };
  const receive = decoder((frame) => {
    if (ended) return;
    if (frame.channel !== 0) {
      const channel = channels.get(frame.channel);
      if (channel) deliver(channel, frame);
      else {
        heldBytes += frame.bytes.length;
        if (
          ![...pending.values()].some((p) => p.stream) ||
          heldBytes > 16 * 1024 * 1024 ||
          early.length >= 4096
        )
          throw new Error("Unexpected hc stream data");
        early.push(frame);
      }
      return;
    }
    if (frame.kind !== DATA) return;
    const msg = record(frame.bytes);
    const id = msg["id"];
    if (typeof id !== "number") return;
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    clearTimeout(call.timer);
    try {
      const result = resultOf(msg);
      call.resolve(call.stream ? { result, channel: register(result) } : { result });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      call.reject(error);
      if (!(error instanceof HcRpcError)) stop(error);
      else if (call.stream && ![...pending.values()].some((p) => p.stream)) {
        early.length = 0;
        heldBytes = 0;
      }
    }
  });
  socket.on("error", stop);
  socket.on("close", () => stop(new Error("hc socket closed")));
  socket.on("data", (chunk: Buffer) => {
    try {
      if (plain === undefined) {
        receive(chunk);
        return;
      }
      const nl = chunk.indexOf(10);
      const part = nl < 0 ? chunk : chunk.subarray(0, nl);
      if (plain.length + part.length > 1024 * 1024) throw new Error("hc hello too large");
      plain = Buffer.concat([plain, part]);
      if (nl < 0) return;
      const info = handshake(record(plain));
      plain = undefined;
      clearTimeout(helloTimer);
      hello.resolve(info);
      receive(chunk.subarray(nl + 1));
    } catch (error) {
      stop(error instanceof Error ? error : new Error(String(error)));
    }
  });
  signal?.addEventListener("abort", abort, { once: true });
  socket.once("connect", () => {
    if (!ended)
      socket.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          method: "hello",
          params: { generation: 1, framed: true },
        }) + "\n",
      );
  });
  const info = await hello.promise;
  const methods = new Set(info.methods);
  async function request(method: string, params: Json, stream: boolean, ms = timeoutMs) {
    if (ended) throw new Error("hc session is closed");
    if (
      !Object.hasOwn(checks, method) ||
      method === "hello" ||
      stream !== (method === "terminal.attach" || method === "events.subscribe") ||
      !methods.has(method)
    )
      throw new Error("Unsupported hc method " + method);
    const id = next++;
    const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    const waiting = Promise.withResolvers<Reply>();
    const timer = setTimeout(() => {
      pending.delete(id);
      const error = new Error("hc " + method + " timed out");
      waiting.reject(error);
      // A late open would strand an unknown live channel on this connection.
      if (stream) stop(error);
    }, ms);
    pending.set(id, { resolve: waiting.resolve, reject: waiting.reject, timer, stream });
    try {
      send(0, DATA, payload);
    } catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      throw error;
    }
    return waiting.promise;
  }
  return { info, request, close: () => stop(new Error("hc session closed by caller")) };
}
