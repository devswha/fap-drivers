import { keptBy } from "../core/create-key.ts";
import { resolveSettings, type Settings } from "../core/env.ts";
import { isRecord, type Json } from "../core/files.ts";
import { receiptFrom, Refusal, settle, type Result } from "../core/result.ts";
import { ops } from "../ops/index.ts";
import { lookupReceipt } from "./receipt-lookup.ts";

// What a call another machine forwarded here carries, and what it answers beyond the call's own.

// With --envelope, stdin is `{ params, env }`: the parameters, and what the calling machine's
// caller handed over in connect({ env }), which the runner this call may start is handed.
export const unwrap = (input: unknown, args: readonly string[]) => {
  const json = isRecord(input) ? input : {};
  if (!args.includes("--envelope")) return { json, env: undefined };
  const env: Record<string, string> = Object.create(null);
  const handed = isRecord(json["env"]) ? json["env"] : {};
  for (const [key, value] of Object.entries(handed)) {
    if (typeof value === "string") env[key] = value;
  }
  return { json: isRecord(json["params"]) ? json["params"] : {}, env };
};

// A create another machine forwarded here says what its key kept when it fails: the thread it
// stored, or nothing.
export const forwardedCreate = async (
  json: Json,
  answer: Result<object>,
): Promise<Result<object>> => {
  if (answer.kind === "ok") return answer;
  const { code, message, ...extra } = answer.error;
  const refusal = new Refusal(code, message, extra);
  const kept = await keptBy(resolveSettings(), ops.thread_create.parse(json), refusal);
  return receiptFrom({ error: kept.body });
};

// A receipt another machine asks for, under the caller's own fact of whether it was given env.
export const forwardedReceipt = (
  json: Json,
  env_given: boolean,
  received: NonNullable<Settings["received"]>,
) => settle(() => lookupReceipt({ ...resolveSettings(), env_given, received }, json));
