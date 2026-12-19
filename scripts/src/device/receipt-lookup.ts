import { requireSharedEnv } from "../core/drivers.ts";
import type { Settings } from "../core/env.ts";
import { isRecord, type Json } from "../core/files.ts";
import { addressedCall, publishedSend, recordedKey } from "../core/idempotency.ts";
import { Refusal } from "../core/result.ts";
import { replaySend } from "../core/send-receipts.ts";
import { locate } from "../core/target.ts";
import { renameParams, sendParams, setModelParams } from "../core/wire.ts";

/** Private reach verb. Old receivers reject the verb, rather than interpreting a
 * recovery request as another mutation. No admission, queue repair or runner launch. */
export const lookupReceipt = async (settings: Settings, json: Json) => {
  const { op, params } = json;
  if (!isRecord(params)) throw new Refusal("invalid_arguments", "Expected the original call.");
  const parsed =
    op === "thread_send"
      ? sendParams(params)
      : op === "thread_rename"
        ? renameParams(params)
        : op === "thread_set_model"
          ? setModelParams(params)
          : undefined;
  const call = parsed && typeof op === "string" && addressedCall(op, parsed);
  if (!call || !parsed) throw new Refusal("invalid_arguments", "Expected a keyed mutation.");
  const made =
    (await recordedKey(settings.stateDir, call)) ??
    (op === "thread_send" ? await publishedSend(settings.stateDir, call, true) : undefined);
  if (made) {
    const { record } = await locate(settings, made.thread, parsed.all_scope);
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
