import { asNumber, asText, isRecord, type Json } from "../../core/disk/files.ts";
import type { Ask, Frame } from "../../driver-kit/specs.ts";

// ACP's frames: JSON-RPC 2.0, one object per line. The host writes strictly (every frame built
// here) and reads tolerantly (a reply is matched by its id alone, whatever else it carries).

/** The error codes ACP gives a meaning (schema `ErrorCode`). */
export const ACP_ERRORS = {
  parse_error: -32700,
  invalid_request: -32600,
  method_not_found: -32601,
  invalid_params: -32602,
  auth_required: -32000,
  resource_not_found: -32002,
  request_cancelled: -32800,
  internal_error: -32603,
  unsupported_version: -32022,
} as const;

export const request = (id: string, method: string, params: Json): Frame => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});

export const notification = (method: string, params: Json): Frame => ({
  jsonrpc: "2.0",
  method,
  params,
});

export const reply = (id: unknown, result: Json): Frame => ({ jsonrpc: "2.0", id, result });

export const errorReply = (id: unknown, code: number, message: string, data?: Json): Frame => ({
  jsonrpc: "2.0",
  id,
  error: { code, message, ...(data === undefined ? {} : { data }) },
});

/** Withdraws a request of the host's own that an interrupt or close overtook. */
export const cancelRequest = (id: string | number): Frame =>
  notification("$/cancel_request", { requestId: id });

export const isReplyTo = (frame: Frame, id: string): boolean =>
  frame["id"] === id && frame["method"] === undefined;

/** A request of the agent's own: it carries an id and a method and waits for the host's reply. */
export const isAgentRequest = (frame: Frame): boolean =>
  frame["id"] !== undefined && typeof frame["method"] === "string";

export class AcpError extends Error {
  readonly code: number | undefined;
  constructor(method: string, code: number | undefined, message: string) {
    super(`${method} failed: ${message}`);
    this.name = "AcpError";
    this.code = code;
  }
}

/** An error this side answers a request with: its code, message and the `data` ACP defines for it. */
export class RpcRefusal extends Error {
  readonly code: number;
  readonly data: Json | undefined;
  constructor(code: number, message: string, data?: Json) {
    super(message);
    this.name = "RpcRefusal";
    this.code = code;
    this.data = data;
  }
}

const parseFrame = (line: string): Frame | undefined => {
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/**
 * The frames of a byte stream, one JSON object per line; a line that is not one is skipped, after
 * `invalid` is told of it (a peer answers it -32700).
 */
export async function* readFrames(
  stream: AsyncIterable<Uint8Array>,
  invalid: (line: string) => void = () => {},
): AsyncGenerator<Frame> {
  const decoder = new TextDecoder();
  let buffered = "";
  for await (const bytes of stream) {
    buffered += decoder.decode(bytes, { stream: true });
    for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      const frame = parseFrame(line);
      if (frame !== undefined) yield frame;
      else if (line.trim() !== "") invalid(line);
    }
  }
  const rest = buffered + decoder.decode();
  const last = parseFrame(rest);
  if (last !== undefined) yield last;
  else if (rest.trim() !== "") invalid(rest);
}

export const errorOf = (
  frame: Frame,
): { readonly code?: number; readonly message: string } | undefined => {
  const error = frame["error"];
  if (!isRecord(error)) return undefined;
  const code = asNumber(error["code"]);
  const message = asText(error["message"]) ?? JSON.stringify(error);
  return code === undefined ? { message } : { code, message };
};

/** Sends one request and answers its result, or throws the agent's error as an AcpError. */
export const call = async (ask: Ask, method: string, params: Json): Promise<Json> => {
  const answer = await ask((id) => ({
    send: request(id, method, params),
    match: (frame) => isReplyTo(frame, id),
  }));
  const failed = errorOf(answer);
  if (failed !== undefined) throw new AcpError(method, failed.code, failed.message);
  return isRecord(answer["result"]) ? answer["result"] : {};
};
