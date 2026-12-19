import type { Settings } from "../env-secrets/env.ts";
import type { Json } from "../disk/files.ts";
import {
  addressedCall,
  claimKey,
  recordedKey,
  releaseKey,
  remember,
  rememberRefusal,
} from "./idempotency.ts";
import type { ThreadId } from "../primitives/ids.ts";
import { targeted, withOperation } from "./operation.ts";
import { cached, cachedRefusal, receiptFrom, Refusal, type Ok } from "../primitives/result.ts";
import { locate, ownerAddress, type Located } from "../thread-store/target.ts";

type Address = {
  readonly thread: string;
  readonly all_scope?: boolean;
  readonly idempotency_key?: string;
};

/** How a keyed call's first answer is stored and given back: the thread it names, and its reading. */
export type FirstAnswer<T extends Json> = {
  readonly thread: (first: T) => ThreadId;
  readonly replay: (stored: Json) => Ok<T>;
};

// A keyed call is one operation (operation.ts) over its key and its thread, from its claim to its
// key's entry, written before the operation lets go: idle is never answered while that entry still
// says pending, and a refusal withdraws the key inside it. A key already used names its thread by
// id, so a replay answers for it whatever the address names by now.
export const keyedCall = async <T extends Json>(
  settings: Settings,
  op: string,
  params: Address,
  work: (located: Located) => Promise<T>,
  answer: FirstAnswer<T>,
): Promise<T> => {
  const call = addressedCall(op, params);
  const owner = async () =>
    call === undefined ? undefined : (await recordedKey(settings.stateDir, call))?.thread;
  const thread = {
    address: params.thread,
    owner,
    ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
  };
  return withOperation(settings, { keys: [call], thread }, async (located) => {
    if (call === undefined) return work(targeted(located));
    const claim = await claimKey(settings.stateDir, call);
    if (claim.kind === "made") {
      // The caller's scope applies to the key's original thread too, however it became known.
      await locate(
        settings,
        ownerAddress(params.thread, claim.made.thread, settings),
        params.all_scope,
      );
      if (!claim.made.first)
        throw new Refusal("idempotency_conflict", `The original ${op} receipt is missing.`, {
          details: { reason: "receipt_missing" },
        });
      return answer.replay(claim.made.first);
    }
    try {
      const first = await work(targeted(located));
      return await cached(first, () =>
        remember(settings.stateDir, call, { thread: answer.thread(first), first }),
      );
    } catch (error) {
      if (error instanceof Refusal && error.body.details?.["reason"] === "delivery_unknown")
        throw await cachedRefusal(error, () => rememberRefusal(settings.stateDir, call, error));
      await releaseKey(settings.stateDir, call);
      throw error;
    }
  });
};

/** A stored first answer given back as it was answered, its warning with it. */
export const replayed = <T extends object>(first: T, warning: unknown): Ok<T> =>
  receiptFrom(undefined, typeof warning === "string" ? warning : undefined, { first });
