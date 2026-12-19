import { createCall } from "../core/create/create-key.ts";
import { isThreadId } from "../core/primitives/ids.ts";
import { threadView } from "../core/views/views.ts";
import { ownerAddress } from "../core/thread-store/target.ts";
import { requireSharedEnv } from "../core/drivers/drivers.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { isRecord, type Json } from "../core/disk/files.ts";
import {
  conflict,
  addressedCall,
  publishedSend,
  recordedKey,
} from "../core/receipts/idempotency.ts";
import { Refusal } from "../core/primitives/result.ts";
import { replayReceipt, replaySend } from "../core/receipts/receipts.ts";
import { locate } from "../core/thread-store/target.ts";
import { ops } from "../ops/index.ts";

/** Private reach verb. Old receivers reject the verb, rather than interpreting a
 * recovery request as another mutation. No admission, queue repair or runner launch. */
export const lookupReceipt = async (settings: Settings, json: Json): Promise<object> => {
  const { op, params } = json;
  if (!isRecord(params)) throw new Refusal("invalid_arguments", "Expected the original call.");
  if (op === "thread_create") {
    const call = createCall(ops.thread_create.parse(params), undefined);
    if (
      !call ||
      (json["thread"] !== undefined &&
        (typeof json["thread"] !== "string" || !isThreadId(json["thread"])))
    )
      throw new Refusal(
        "invalid_arguments",
        "Expected a keyed create and an optional whole thread ID.",
      );
    const made = await recordedKey(settings.stateDir, call);
    if (!made || (json["thread"] !== undefined && json["thread"] !== made.thread))
      throw conflict(call);
    const { record } = await locate(settings, `local/${made.thread}`, false);
    await requireSharedEnv(settings, record);
    return {
      ...made.first,
      key: call.key,
      thread: made.first?.["thread"] ?? (await threadView(settings.stateDir, record)),
      ...(made.turn_id && { prompt: replayReceipt(settings, record, made.turn_id) }),
    };
  }
  const keyed =
    op === "thread_send" ||
    op === "thread_rename" ||
    op === "thread_set_model" ||
    op === "thread_set_reasoning" ||
    op === "thread_retract";
  const parsed = keyed ? ops[op].parse(params) : undefined;
  const call = parsed && typeof op === "string" && addressedCall(op, parsed);
  if (!call || !parsed) throw new Refusal("invalid_arguments", "Expected a keyed mutation.");
  const made =
    (await recordedKey(settings.stateDir, call)) ??
    (op === "thread_send" ? await publishedSend(settings.stateDir, call, true) : undefined);
  if (made) {
    const { record } = await locate(
      settings,
      ownerAddress(parsed.thread, made.thread, settings),
      parsed.all_scope,
    );
    // The answer names the key it matched and the thread the address resolved to here, so the
    // sender can check the receipt against them, whatever spelling it addressed the thread by.
    const matched = { key: call.key, thread: record.thread };
    if (op === "thread_send" && made.turn_id) {
      await requireSharedEnv(settings, record);
      return { receipt: await replaySend(settings, record, made.turn_id), ...matched };
    }
    if (made.first) return { receipt: made.first, ...matched };
  }
  throw new Refusal("not_found", "No receipt for those arguments was found.");
};
