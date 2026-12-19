import { isRecord, type Json } from "../disk/files.ts";
import { CLOSE, CREDIT, DATA, RESIZE, type Frame, type Send } from "./hc-frames.ts";

export type TerminalFrame =
  | { kind: "data"; bytes: Uint8Array }
  | { kind: "resize"; cols: number; rows: number };

export type Notification = { method: string; params: Json };

// Each consumer advances its own credit window. A slow terminal must not
// block other channels or replies to RPCs sharing this socket.
export class HcChannel {
  readonly id: number;
  private readonly send: Send;
  private readonly timeout: () => void;
  private readonly timeoutMs: number;
  private readonly queue: TerminalFrame[] = [];
  private offset = 0;
  private pendingBytes = 0;
  private readonly end = Promise.withResolvers<Json | null>();
  readonly closed = this.end.promise;
  private timer?: ReturnType<typeof setTimeout>;
  private wake: (() => void) | undefined;
  private reading = false;
  private closing = false;
  private finished = false;
  private error: Error | undefined;

  constructor(id: number, send: Send, timeoutMs: number, timeout: () => void) {
    this.id = id;
    this.send = send;
    this.timeoutMs = timeoutMs;
    this.timeout = timeout;
  }

  get active() {
    return !this.closing && !this.finished;
  }

  write(kind: number, payload: Uint8Array) {
    if (this.closing || this.finished) throw new Error("hc channel is closed");
    this.send(this.id, kind, payload);
  }

  receive(frame: Frame) {
    if (this.closing || this.finished) return;
    const { kind, bytes } = frame;
    if (kind === DATA) {
      this.pendingBytes += bytes.length;
      if (this.pendingBytes > 16 * 1024 * 1024)
        throw new Error("hc stream exceeded its credit window");
      this.queue.push({ kind: "data", bytes });
    } else if (kind === RESIZE) {
      if (bytes.length !== 4) throw new Error("Invalid hc resize");
      this.queue.push({ kind: "resize", cols: bytes.readUInt16LE(), rows: bytes.readUInt16LE(2) });
    } else return;
    if (this.queue.length - this.offset > 65536) throw new Error("Too many queued hc frames");
    this.wake?.();
  }

  finish(reason: Json | null, error?: Error) {
    if (this.finished) return;
    this.finished = true;
    this.error = error;
    clearTimeout(this.timer);
    this.wake?.();
    this.end.resolve(reason);
  }

  // A detach waits for the peer's CLOSE. The caller can then transfer input
  // without an old channel still writing. Detach never kills the terminal.
  async close() {
    if (!this.closing && !this.finished) {
      this.closing = true;
      this.queue.length = 0;
      this.timer = setTimeout(this.timeout, this.timeoutMs);
      this.send(this.id, CLOSE, Buffer.alloc(0));
      this.wake?.();
    }
    await this.closed;
    if (this.error) throw this.error;
  }

  async *frames(): AsyncGenerator<TerminalFrame> {
    if (this.reading) throw new Error("hc stream already has a reader");
    this.reading = true;
    try {
      while (!this.closing) {
        const frame = this.queue[this.offset];
        if (!frame) {
          if (this.error) throw this.error;
          if (this.finished) return;
          await new Promise<void>((resolve) => {
            this.wake = resolve;
          });
          this.wake = undefined;
          continue;
        }
        this.offset += 1;
        if (this.offset === this.queue.length || this.offset >= 128) {
          this.queue.splice(0, this.offset);
          this.offset = 0;
        }
        const length = frame.kind === "data" ? frame.bytes.byteLength : 0;
        this.pendingBytes -= length;
        yield frame;
        if (length && !this.closing && !this.finished) {
          const credit = Buffer.alloc(4);
          credit.writeUInt32LE(length);
          this.write(CREDIT, credit);
        }
      }
    } finally {
      if (!this.finished) await this.close();
    }
  }
}

export async function* notifications(channel: HcChannel): AsyncGenerator<Notification> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  for await (const frame of channel.frames()) {
    if (frame.kind !== "data") throw new Error("Unexpected resize on hc events");
    buffer += decoder.decode(frame.bytes, { stream: true });
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      const row: unknown = JSON.parse(line);
      if (!isRecord(row) || typeof row["method"] !== "string" || !isRecord(row["params"])) {
        throw new Error("Malformed hc notification");
      }
      yield { method: row["method"], params: row["params"] };
    }
    if (buffer.length > 16 * 1024 * 1024) throw new Error("hc event line too large");
  }
  if ((buffer + decoder.decode()).trim()) throw new Error("Incomplete hc notification");
}
