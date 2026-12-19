import { isRecord, type Json } from "../disk/files.ts";
import type { Call } from "./idempotency.ts";

// What identifies a keyed call's request, so a repeat of its key with other arguments is refused:
// a hash of the request in one canonical form, which a record from before that form still matches.

const sha = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

// One text for one value, whatever order its keys were built in: every object's keys sorted.
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key])]),
  );
};

// Workspace visibility authorizes this invocation; it is not part of the mutation.
// Keep the complete params on Call for dispatch and authorization (including receipt lookup).
const requestFields = ({ op, params }: Call) => {
  if (op === "thread_create" || !isRecord(params) || !("all_scope" in params)) return params;
  const { all_scope: _scope, ...request } = params;
  return request;
};

export const fingerprint = (call: Call): string =>
  sha(JSON.stringify(canonical(requestFields(call))));

// The key order of the parsers that came before canonical fingerprints (core/wire.ts and
// core/create/create-params.ts), which every record they keyed hashed. Kept here, a change to the order
// ops/fields.ts declares leaves those records matching.
const PARSED: Readonly<Record<string, readonly string[]>> = {
  thread_create: [
    ["harness", "prompt", "name", "alias", "cwd", "model", "idempotency_key", "fork_from"],
    ["surface", "reasoning", "permission_preset", "skills", "add_dirs", "extra_args"],
    ["handover", "memory", "parent", "origin", "json_schema", "device"],
  ].flat(),
  thread_send: [
    ["thread", "all_scope", "message", "delivery", "expected_turn_id", "summary"],
    ["idempotency_key"],
  ].flat(),
  thread_rename: ["thread", "all_scope", "idempotency_key", "name", "alias"],
  thread_set_model: ["thread", "all_scope", "idempotency_key", "model", "provider"],
  thread_set_reasoning: ["thread", "all_scope", "idempotency_key", "level", "scope"],
};

// `request` in the order of its op's parser, or none when it holds a key that parser never gave.
const parsedOrder = (order: readonly string[], request: Json): Json | undefined =>
  Object.keys(request).every((key) => request[key] === undefined || order.includes(key))
    ? Object.fromEntries(order.filter((key) => key in request).map((key) => [key, request[key]]))
    : undefined;

// Such a record hashed the request without its scope, or before sisyphuslabs/omo-harness-skill#62 with it after the thread.
const parsedPrints = (call: Call): readonly string[] => {
  const order = PARSED[call.op];
  const request = requestFields(call);
  if (order === undefined || !isRecord(request)) return [];
  const thread = call.op !== "thread_create" && typeof request["thread"] === "string";
  const scoped = thread ? [false, true].map((all_scope) => ({ ...request, all_scope })) : [];
  return [request, ...scoped].flatMap((shape) => {
    const parsed = parsedOrder(order, shape);
    return parsed === undefined ? [] : [sha(JSON.stringify(parsed))];
  });
};

/** Whether a stored fingerprint is this call's, as hashed now or by a record from before. */
export const matchesFingerprint = (call: Call, stored: unknown): boolean =>
  stored === fingerprint(call) ||
  (typeof stored === "string" && parsedPrints(call).includes(stored));
