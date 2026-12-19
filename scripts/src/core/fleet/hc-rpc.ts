// One JSON-RPC call to herdr-core over its socket: a request line out, the answer with its id
// back, ended early by a timeout or an AbortSignal.
import { createConnection } from "node:net";
import { StringDecoder } from "node:string_decoder";
import type { HcMethods } from "./hc-types.ts";
import { asText, isRecord } from "../disk/files.ts";

export type HcRpcOptions = {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
};

export class HcRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;
  readonly kind?: string;
  readonly hint?: string;

  constructor(message: string, code: number, data?: unknown) {
    super(message);
    this.name = "HcRpcError";
    this.code = code;
    this.data = data;
    if (isRecord(data)) {
      const kind = asText(data["kind"]);
      const hint = asText(data["hint"]);
      if (kind !== undefined) this.kind = kind;
      if (hint !== undefined) this.hint = hint;
    }
  }
}

export function hcReplyError(err: unknown, fallback: string): HcRpcError | undefined {
  if (!isRecord(err)) return undefined;
  const message = asText(err["message"]) ?? fallback;
  const code = typeof err["code"] === "number" ? err["code"] : -32000;
  return new HcRpcError(message, code, err["data"]);
}

let nextRequestId = 1;

const abortError = (): DOMException => new DOMException("The operation was aborted.", "AbortError");

export type HcCall = Exclude<keyof HcMethods, "hello" | "terminal.attach" | "events.subscribe">;

export const hcRpc = <M extends HcCall>(
  socketPath: string,
  method: M,
  params: HcMethods[M]["params"],
  options: HcRpcOptions = {},
): Promise<Record<string, unknown>> =>
  new Promise((resolve, reject) => {
    const { signal, timeoutMs } = options;
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const reqId = nextRequestId;
    nextRequestId += 1;

    const socket = createConnection(socketPath);
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
      socket.removeAllListeners();
      socket.destroy();
    };

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    const succeed = (result: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = (): void => {
      fail(abortError());
    };

    const handleLine = (line: string): void => {
      if (line.trim() === "") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        fail(new Error(`herdr-core answered invalid JSON: ${String(error)}`));
        return;
      }
      if (!isRecord(parsed) || parsed["id"] !== reqId) return;
      const err = hcReplyError(parsed["error"], `herdr-core RPC error on ${method}`);
      if (err) {
        fail(err);
        return;
      }
      const result = parsed["result"];
      succeed(isRecord(result) ? result : {});
    };

    if (signal !== undefined) signal.addEventListener("abort", onAbort, { once: true });
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        fail(new Error(`herdr-core ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    socket.on("error", (error) => {
      fail(error);
    });

    socket.on("connect", () => {
      const payload = JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params });
      socket.write(`${payload}\n`);
    });

    socket.on("data", (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        handleLine(line);
        if (settled) return;
        nl = buffer.indexOf("\n");
      }
    });

    socket.on("close", () => {
      if (settled) return;
      const tail = `${buffer}${decoder.end()}`;
      if (tail.trim() !== "") handleLine(tail);
      if (!settled) fail(new Error(`herdr-core closed the socket before answering ${method}`));
    });
  });
