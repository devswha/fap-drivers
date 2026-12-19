import { isRecord, type Json } from "../core/disk/files.ts";
import { ERROR_CODES, type ErrorBody } from "../core/primitives/result.ts";
import { VOCABULARIES, type Vocabulary } from "../core/events/vocabulary.ts";

// The pipe route's frames: one JSON-RPC 2.0 object per line. The caller sends four requests
// (hello, call, subscribe, close) and two notifications (credit, cancel); the host answers each
// request and sends two notifications of its own (event, end), never a request. A line that reads
// as none of these, or carries a key none of them has, is no frame. Every frame is built here in
// one key order, so a frame read and written again is the line it was read from.

type Selector = "exact" | "bare";

export type CallParams = {
  readonly op: string;
  readonly params: Json;
  readonly env_given?: boolean;
  readonly env?: Readonly<Record<string, string>>;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly selector?: Selector;
};

export type SubscribeParams = {
  readonly thread: string;
  readonly from_seq?: number;
  readonly from_turn?: string;
  readonly replay?: boolean;
  readonly until_idle?: boolean;
  readonly vocabulary?: Vocabulary;
  readonly all_scope?: boolean;
  readonly selector?: Selector;
};

type Hello = { readonly versions: readonly number[] };

export type Request =
  | { readonly id: number; readonly method: "hello"; readonly params: Hello }
  | { readonly id: number; readonly method: "call"; readonly params: CallParams }
  | { readonly id: number; readonly method: "subscribe"; readonly params: SubscribeParams }
  | {
      readonly id: number;
      readonly method: "close";
      readonly params: Readonly<Record<string, never>>;
    };

export type CallerNote =
  | { readonly method: "credit"; readonly params: { readonly sub: number; readonly n: number } }
  | { readonly method: "cancel"; readonly params: { readonly id: number } };

export type CallerFrame = Request | CallerNote;

type RpcError = { readonly code: number; readonly message: string; readonly data?: Json };

/** The link versions this skill speaks, at either end of a pipe. */
export const LINK_VERSIONS: readonly number[] = [1];

/**
 * The code of a host's error reply: the request failed on the host with an error of its own
 * (`failed`), the host had said goodbye when it read the request and ran none of it
 * (`not_dispatched`), so the caller may send it again on a fresh pipe, or the caller's hello
 * listed no version the host speaks (`link_version`, with the host's own in `data.versions`), so
 * the host dispatches nothing on that pipe and ends it.
 */
export const ERROR_REPLY = { failed: 1, not_dispatched: 2, link_version: 3 } as const;

export type Reply =
  | { readonly id: number; readonly result: Json }
  | { readonly id: number; readonly error: RpcError };

type HostNote =
  | { readonly method: "event"; readonly params: { readonly sub: number; readonly event: Json } }
  | {
      readonly method: "end";
      readonly params: { readonly sub: number; readonly error?: ErrorBody };
    };

export type HostFrame = Reply | HostNote;

export const encode = (frame: CallerFrame | HostFrame): string =>
  JSON.stringify({ jsonrpc: "2.0", ...frame });

const parsed = (line: string): Json | undefined => {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  return isRecord(value) && value["jsonrpc"] === "2.0" ? value : undefined;
};

const only = (json: Json, keys: readonly string[]): boolean =>
  Object.keys(json).every((key) => keys.includes(key));

// Ids, subscriptions and credit are counted from one; a seq may be zero.
const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;

const position = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const flag = (value: unknown): boolean => value === undefined || typeof value === "boolean";

const selectorOf = (value: unknown): Selector | undefined =>
  value === "exact" || value === "bare" ? value : undefined;

const textMap = (value: unknown): Readonly<Record<string, string>> | undefined => {
  if (!isRecord(value)) return undefined;
  const entries = Object.entries(value);
  const texts = entries.filter((entry): entry is [string, string] => typeof entry[1] === "string");
  return texts.length === entries.length ? Object.fromEntries(texts) : undefined;
};

const callParams = (json: Json): CallParams | undefined => {
  const { op, params, env_given, env, secrets, selector } = json;
  const handed = env === undefined ? undefined : textMap(env);
  const handedSecrets = secrets === undefined ? undefined : textMap(secrets);
  const chosen = selector === undefined ? undefined : selectorOf(selector);
  if (
    !only(json, ["op", "params", "env_given", "env", "secrets", "selector"]) ||
    typeof op !== "string" ||
    op === "" ||
    !isRecord(params) ||
    !flag(env_given) ||
    (env !== undefined && handed === undefined) ||
    (secrets !== undefined && handedSecrets === undefined) ||
    (selector !== undefined && chosen === undefined)
  )
    return undefined;
  return {
    op,
    params,
    ...(typeof env_given === "boolean" ? { env_given } : {}),
    ...(handed === undefined ? {} : { env: handed }),
    ...(handedSecrets === undefined ? {} : { secrets: handedSecrets }),
    ...(chosen === undefined ? {} : { selector: chosen }),
  };
};

const subscribeParams = (json: Json): SubscribeParams | undefined => {
  const { thread, from_seq, from_turn, replay, until_idle, vocabulary, all_scope, selector } = json;
  const seq = from_seq === undefined ? undefined : position(from_seq);
  const chosen = selector === undefined ? undefined : selectorOf(selector);
  const asked = VOCABULARIES.find((known) => known === vocabulary);
  const keys = [
    "thread",
    "from_seq",
    "from_turn",
    "replay",
    "until_idle",
    "vocabulary",
    "all_scope",
    "selector",
  ];
  if (
    !only(json, keys) ||
    typeof thread !== "string" ||
    thread === "" ||
    (from_seq !== undefined && seq === undefined) ||
    (from_turn !== undefined && typeof from_turn !== "string") ||
    !flag(replay) ||
    !flag(until_idle) ||
    (vocabulary !== undefined && asked === undefined) ||
    !flag(all_scope) ||
    (selector !== undefined && chosen === undefined)
  )
    return undefined;
  return {
    thread,
    ...(seq === undefined ? {} : { from_seq: seq }),
    ...(typeof from_turn === "string" ? { from_turn } : {}),
    ...(typeof replay === "boolean" ? { replay } : {}),
    ...(typeof until_idle === "boolean" ? { until_idle } : {}),
    ...(asked === undefined ? {} : { vocabulary: asked }),
    ...(typeof all_scope === "boolean" ? { all_scope } : {}),
    ...(chosen === undefined ? {} : { selector: chosen }),
  };
};

const helloParams = (json: Json): Hello | undefined => {
  const versions = json["versions"];
  if (!only(json, ["versions"]) || !Array.isArray(versions) || versions.length === 0)
    return undefined;
  const counted = versions.map(count).filter((version) => version !== undefined);
  return counted.length === versions.length ? { versions: counted } : undefined;
};

const callerNote = (method: unknown, params: Json): CallerNote | undefined => {
  if (method === "credit") {
    const sub = count(params["sub"]);
    const n = count(params["n"]);
    if (!only(params, ["sub", "n"]) || sub === undefined || n === undefined) return undefined;
    return { method: "credit", params: { sub, n } };
  }
  const id = count(params["id"]);
  if (method !== "cancel" || !only(params, ["id"]) || id === undefined) return undefined;
  return { method: "cancel", params: { id } };
};

/** A line the caller sent, read by the host; undefined when it is no frame. */
export const callerFrame = (line: string): CallerFrame | undefined => {
  const json = parsed(line);
  if (json === undefined || !only(json, ["jsonrpc", "id", "method", "params"])) return undefined;
  const { method, params } = json;
  if (!isRecord(params)) return undefined;
  if (json["id"] === undefined) return callerNote(method, params);
  const id = count(json["id"]);
  if (id === undefined) return undefined;
  if (method === "hello") {
    const hello = helloParams(params);
    return hello === undefined ? undefined : { id, method, params: hello };
  }
  if (method === "call") {
    const call = callParams(params);
    return call === undefined ? undefined : { id, method, params: call };
  }
  if (method === "subscribe") {
    const subscribe = subscribeParams(params);
    return subscribe === undefined ? undefined : { id, method, params: subscribe };
  }
  return method === "close" && Object.keys(params).length === 0
    ? { id, method, params: {} }
    : undefined;
};

const errorBody = (value: unknown): ErrorBody | undefined => {
  if (!isRecord(value) || !only(value, ["code", "message", "next_action", "details"]))
    return undefined;
  const code = ERROR_CODES.find((known) => known === value["code"]);
  const { message, next_action, details } = value;
  if (code === undefined || typeof message !== "string") return undefined;
  if (next_action !== undefined && typeof next_action !== "string") return undefined;
  if (details !== undefined && !isRecord(details)) return undefined;
  return {
    code,
    message,
    ...(typeof next_action === "string" ? { next_action } : {}),
    ...(isRecord(details) ? { details } : {}),
  };
};

const rpcError = (value: unknown): RpcError | undefined => {
  if (!isRecord(value) || !only(value, ["code", "message", "data"])) return undefined;
  const { code, message, data } = value;
  if (typeof code !== "number" || !Number.isSafeInteger(code) || typeof message !== "string")
    return undefined;
  if (data !== undefined && !isRecord(data)) return undefined;
  return { code, message, ...(isRecord(data) ? { data } : {}) };
};

/** A line the host sent, read by the caller; undefined when it is no frame. */
export const hostFrame = (line: string): HostFrame | undefined => {
  const json = parsed(line);
  if (json === undefined) return undefined;
  if (json["id"] !== undefined) {
    const id = count(json["id"]);
    const { result } = json;
    const error = rpcError(json["error"]);
    if (id === undefined) return undefined;
    if (only(json, ["jsonrpc", "id", "result"]) && isRecord(result)) return { id, result };
    return only(json, ["jsonrpc", "id", "error"]) && error !== undefined
      ? { id, error }
      : undefined;
  }
  const { method, params } = json;
  if (!only(json, ["jsonrpc", "method", "params"]) || !isRecord(params)) return undefined;
  const sub = count(params["sub"]);
  if (sub === undefined) return undefined;
  if (method === "event") {
    const { event } = params;
    return only(params, ["sub", "event"]) && isRecord(event)
      ? { method, params: { sub, event } }
      : undefined;
  }
  if (method !== "end" || !only(params, ["sub", "error"])) return undefined;
  if (params["error"] === undefined) return { method, params: { sub } };
  const error = errorBody(params["error"]);
  return error === undefined ? undefined : { method, params: { sub, error } };
};
