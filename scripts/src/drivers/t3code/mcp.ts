import type { Clock } from "../../core/primitives/clock.ts";
import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import { HttpUnreachable } from "../../core/primitives/http.ts";

// T3 Code's MCP endpoint over streamable HTTP (protocol 2025-06-18): one POST per JSON-RPC
// message, the session named by the `mcp-session-id` header the server answers initialize with.
// Every request has a deadline from the injected clock, so a server that stops answering never
// holds a caller; the network comes in through `fetch`, so a test serves it.

export type Fetch = (
  url: string,
  init: RequestInit & { readonly signal: AbortSignal },
) => Promise<Response>;

/** What T3 talks through: the network and time, both replaceable by a test. */
export type Wire = { readonly fetch: Fetch; readonly clock: Clock };

export const PROTOCOL = "2025-06-18";
/** How long one plain request may take; a wait asks for more than its own timeout. */
export const CALL_MS = 30_000;

/** The server refused the credential: sign in again. */
export class Unauthorized extends Error {
  constructor() {
    super("T3 Code refused the stored sign-in (HTTP 401)");
    this.name = "Unauthorized";
  }
}

/** No answer at all: refused, reset, or past the deadline. */
export class Unreachable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Unreachable";
  }
}

/** A tool's own failure: `isError` with T3's `{ code, message }`, or a JSON-RPC error. */
export class ToolFailed extends Error {
  readonly code: string;
  readonly tool: string;
  constructor(tool: string, code: string, message: string) {
    super(`${tool}: ${code}: ${message}`);
    this.name = "ToolFailed";
    this.code = code;
    this.tool = tool;
  }
}

/** Runs `work` with a signal that aborts after `ms` of the clock's time. */
export const withDeadline = async <T>(
  clock: Clock,
  ms: number,
  what: string,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const expired = new AbortController();
  const done = new AbortController();
  const timer = clock.after(ms, done.signal).then(() => {
    if (!done.signal.aborted) expired.abort();
  });
  try {
    return await work(expired.signal);
  } catch (error) {
    if (expired.signal.aborted) throw new Unreachable(`${what}: no answer within ${ms} ms`);
    if (error instanceof HttpUnreachable) throw new Unreachable(`${what}: ${error.message}`);
    throw error;
  } finally {
    done.abort();
    await timer;
  }
};

export type Posted = { readonly status: number; readonly headers: Headers; readonly text: string };

/** One request with a deadline; refused connections and timeouts become Unreachable. */
export const post = (
  wire: Wire,
  url: string,
  init: { readonly headers: Readonly<Record<string, string>>; readonly body: string },
  ms = CALL_MS,
): Promise<Posted> =>
  withDeadline(wire.clock, ms, `POST ${new URL(url).pathname}`, async (signal) => {
    const response = await wire.fetch(url, { method: "POST", ...init, signal });
    return { status: response.status, headers: response.headers, text: await response.text() };
  });

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/** The JSON-RPC message answering `id`: a plain JSON body, or one `data:` line of an event stream. */
export const replyOf = (text: string, id: number): Json | undefined => {
  const whole = parseJson(text);
  if (isRecord(whole)) return whole;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const frame = parseJson(line.slice(5).trim());
    if (isRecord(frame) && frame["id"] === id) return frame;
  }
  return undefined;
};

/** T3's `{ code, message }` body of a failed tool result. */
const failureOf = (tool: string, result: Json): ToolFailed => {
  const content = Array.isArray(result["content"]) ? result["content"] : [];
  const first: unknown = content[0];
  const text = isRecord(first) ? (asText(first["text"]) ?? "") : "";
  const body = parseJson(text);
  return isRecord(body)
    ? new ToolFailed(tool, asText(body["code"]) ?? "tool_error", asText(body["message"]) ?? text)
    : new ToolFailed(tool, "tool_error", text);
};

const valueOf = (result: Json): unknown => {
  if (result["structuredContent"] !== undefined) return result["structuredContent"];
  const content = Array.isArray(result["content"]) ? result["content"] : [];
  const first: unknown = content[0];
  return isRecord(first) ? parseJson(asText(first["text"]) ?? "") : undefined;
};

export type Session = {
  /** The server's own version, from its initialize answer. */
  readonly version: string;
  /** Calls one tool and answers its structured result; throws ToolFailed, Unauthorized, Unreachable. */
  readonly call: (tool: string, args: Json, ms?: number) => Promise<unknown>;
};

/** Opens an MCP session at `origin` with a bearer token, which goes nowhere but its header. */
export const openSession = async (wire: Wire, origin: string, token: string): Promise<Session> => {
  const url = new URL("/mcp", origin).href;
  let sessionId: string | undefined;
  let next = 0;
  const send = async (message: Json, ms: number): Promise<Posted> => {
    const posted = await post(
      wire,
      url,
      {
        headers: {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          ...(sessionId === undefined
            ? {}
            : { "mcp-session-id": sessionId, "mcp-protocol-version": PROTOCOL }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      },
      ms,
    );
    if (posted.status === 401) throw new Unauthorized();
    if (posted.status >= 300) {
      throw new Unreachable(
        `T3 Code answered HTTP ${posted.status} on /mcp: ${posted.text.slice(0, 200)}`,
      );
    }
    sessionId = posted.headers.get("mcp-session-id") ?? sessionId;
    return posted;
  };
  const request = async (method: string, params: Json, ms: number): Promise<Json> => {
    next += 1;
    const id = next;
    const posted = await send({ id, method, params }, ms);
    const reply = replyOf(posted.text, id);
    if (reply === undefined)
      throw new Unreachable(`T3 Code answered ${method} with no JSON-RPC reply`);
    return reply;
  };
  const init = await request(
    "initialize",
    {
      protocolVersion: PROTOCOL,
      capabilities: {},
      clientInfo: { name: "fap-drivers", version: "1" },
    },
    CALL_MS,
  );
  const result = isRecord(init["result"]) ? init["result"] : {};
  const info = isRecord(result["serverInfo"]) ? result["serverInfo"] : {};
  await send({ method: "notifications/initialized" }, CALL_MS);
  return {
    version: asText(info["version"]) ?? "",
    call: async (tool, args, ms = CALL_MS) => {
      const reply = await request("tools/call", { name: tool, arguments: args }, ms);
      const error = reply["error"];
      if (isRecord(error)) {
        throw new ToolFailed(
          tool,
          "invalid_request",
          asText(error["message"]) ?? JSON.stringify(error),
        );
      }
      const answered = isRecord(reply["result"]) ? reply["result"] : {};
      if (answered["isError"] === true) throw failureOf(tool, answered);
      return valueOf(answered);
    },
  };
};
