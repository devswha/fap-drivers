import { keptBy } from "../core/create/create-key.ts";
import { resolveSettings } from "../core/env-secrets/env.ts";
import { isRecord, type Json } from "../core/disk/files.ts";
import { receiptFrom, Refusal, type Result } from "../core/primitives/result.ts";
import { ops } from "../ops/index.ts";

// What a call another machine forwarded here carries, and what it answers beyond the call's own.

// With --envelope, stdin is `{ params, env }`: the parameters, and what the calling machine's
// caller handed over in connect({ env }), which the runner this call may start is handed.
const readMap = (raw: unknown): Record<string, string> | undefined => {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
};

export const unwrap = (input: unknown, args: readonly string[]) => {
  const json = isRecord(input) ? input : {};
  if (!args.includes("--envelope")) return { json, env: undefined, secrets: undefined };
  return {
    json: isRecord(json["params"]) ? json["params"] : {},
    env: readMap(json["env"]),
    secrets: readMap(json["secrets"]),
  };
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
