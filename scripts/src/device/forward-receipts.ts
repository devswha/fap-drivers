import { parseAddress } from "../core/thread-store/target.ts";
import { createMachine } from "./create-machine.ts";
import { rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Settings } from "../core/env-secrets/env.ts";
import { handedCheck, refuseOtherValues } from "../core/calls/handed.ts";
import { isRecord, readJson, writeJson, type Json } from "../core/disk/files.ts";
import {
  conflict,
  fingerprint,
  matchesFingerprint,
  type Call,
} from "../core/receipts/idempotency.ts";
import { cached, cachedRefusal, receiptFrom, Refusal } from "../core/primitives/result.ts";
import { isThreadId } from "../core/primitives/ids.ts";
import { indexReceipt } from "../core/receipts/receipt-index.ts";
import { answered, linkTo } from "../link/link.ts";
import { deliveryUnknown } from "./omo-outcome.ts";
import { type Route } from "./route.ts";
import { type ToolsRoute } from "./tools-calls.ts";
import { relayCall } from "./relay-call.ts";
import { requireTools } from "./tools-port.ts";

export type Policy<D, T> = {
  readonly op: string;
  readonly reach: (device: string, first: Json, qualifier?: string) => D;
  readonly tools: (first: Json) => T;
};

// A provisional record reserves the dispatch; it does not settle the receipt. Only
// the original receiver is consulted, with a read-only verb old receivers reject.
const repairPath = (settings: Settings, path: string) =>
  join(settings.stateDir, "unindexed-receipts", `forward-${basename(path)}`);
const storeAnswer = (settings: Settings, path: string, held: Json, first: object) => {
  const record = { ...held, first };
  return indexReceipt(() => writeJson(path, record), repairPath(settings, path), record);
};

// An address known to be an id (a whole id, or one this machine resolved through its pointer when
// the key was first used) can only resolve to a thread equal to it. Any other address is a
// name, which may resolve to any thread, however its letters read.
const resolves = (address: string, byId: boolean, resolved: string): boolean =>
  !byId || resolved === address;

// The salted check of the handed values, so a replay with other values is refused by name.
const envOf = (settings: Settings) => {
  const env = handedCheck(settings);
  return env === undefined ? {} : { env };
};

const threadOf = (receipt: Json): unknown =>
  isRecord(receipt["thread"]) ? receipt["thread"]["thread"] : receipt["thread"];

export const earlier = async <D extends object, T extends object>(
  settings: Settings,
  path: string,
  call: Call,
  policy: Policy<D, T>,
): Promise<D | T | undefined> => {
  const held = await readJson(path);
  if (!held) return undefined;
  if (!matchesFingerprint(call, held["fingerprint"])) throw conflict(call);
  refuseOtherValues(settings, held["env"]);
  const stored =
    isRecord(held["first"]) && held["first"]["status"] !== "pending"
      ? held
      : ((await readJson(repairPath(settings, path))) ?? held);
  const { first, device, thread, tools } = stored;
  const original =
    isRecord(call.params) && typeof call.params["thread"] === "string"
      ? parseAddress(call.params["thread"])
      : undefined;
  const mismatch =
    original?.device !== undefined &&
    (original.thread !== thread ||
      typeof device !== "string" ||
      !(await createMachine(settings, original.device)).owns(device));
  const exact =
    held["by_id"] === true ||
    (held["by_id"] === undefined && typeof thread === "string" && isThreadId(thread));
  if (
    typeof device !== "string" ||
    typeof thread !== "string" ||
    mismatch ||
    (stored !== held && !matchesFingerprint(call, stored["fingerprint"])) ||
    tools !== held["tools"] ||
    device !== held["device"] ||
    thread !== held["thread"] ||
    (isRecord(first) &&
      (first["device"] !== device ||
        (exact && threadOf(first) !== thread && threadOf(first) !== `${device}/${thread}`)))
  )
    throw deliveryUnknown(
      new Refusal("device_unavailable", "The cached receipt does not identify its receiver."),
    );
  // An old record does not attest the scope in which its receipt was obtained.
  // On a narrower retry only the receiver may authorize releasing that receipt.
  const broad = isRecord(call.params) && call.params["all_scope"] === true;
  const recheck = !broad && stored["all_scope"] !== false;
  if (tools === true) {
    requireTools(settings.tools);
    if (recheck && isRecord(first)) {
      const owner = threadOf(first);
      const id =
        typeof owner === "string" && owner.startsWith(`${device}/`)
          ? owner.slice(device.length + 1)
          : owner;
      if (typeof id !== "string" || !isThreadId(id))
        throw new Refusal(
          "scope_denied",
          "The receipt has no thread to authorize in this workspace.",
          { details: { reason: "receipt_unscoped" } },
        );
      await relayCall(
        settings,
        { kind: "omo-threads", device, thread: id, byId: true },
        "thread_read",
        { thread: id, max_bytes: 1, all_scope: false },
      );
    }
  }
  if (isRecord(first) && first["status"] !== "pending" && (!recheck || tools === true))
    return receiptFrom(undefined, undefined, {
      first: tools === true ? policy.tools(first) : policy.reach(device, first, original?.device),
    });
  if (tools !== true && isRecord(call.params)) {
    try {
      const answer = answered(
        await linkTo(settings, device).call(
          "thread_receipt",
          {
            op: call.op,
            params: { ...call.params, thread },
          },
          { byId: exact },
        ),
      );
      const receipt = answer["receipt"];
      // A receipt counts only for this call's key and for the thread the receiver resolved the
      // address to; any other is no answer.
      if (
        isRecord(receipt) &&
        answer["key"] === call.key &&
        typeof answer["thread"] === "string" &&
        threadOf(receipt) === answer["thread"] &&
        resolves(thread, exact, answer["thread"])
      ) {
        const found = policy.reach(device, { ...receipt, device }, original?.device);
        if (isRecord(first) && first["status"] !== "pending") {
          if (threadOf(first) !== answer["thread"] || first["turn_id"] !== receipt["turn_id"])
            throw new Refusal(
              "device_unavailable",
              "Receipt lookup contradicts the original thread or turn.",
            );
          return policy.reach(device, first, original?.device);
        }
        return cached(found, () =>
          storeAnswer(settings, path, { ...held, all_scope: broad }, found),
        );
      }
    } catch (error) {
      if (!(error instanceof Refusal) || error.body.code === "scope_denied") throw error;
    }
  }
  if ((!recheck || tools === true) && isRecord(first))
    return tools === true ? policy.tools(first) : policy.reach(device, first, original?.device);
  throw deliveryUnknown(
    new Refusal("device_unavailable", "The first call has no confirmed receipt.", {
      details: { thread, device, idempotency_key: call.key },
    }),
  );
};

export const foreign = async <D extends object, T extends object>(
  settings: Settings,
  path: string,
  call: Call,
  policy: Policy<D, T>,
  dispatch: () => Promise<D | T>,
  route: Route | ToolsRoute,
): Promise<D | T> => {
  const firstReceipt = await earlier(settings, path, call, policy);
  if (firstReceipt) return firstReceipt;
  const held = {
    protocol: 5,
    all_scope: isRecord(call.params) && call.params["all_scope"] === true,
    fingerprint: fingerprint(call),
    device: route.device,
    thread: route.thread,
    by_id: route.byId === true || route.pointer !== undefined,
    tools: "kind" in route,
    ...envOf(settings),
  };
  await writeJson(path, held);
  try {
    const first = await dispatch();
    return cached(first, () => storeAnswer(settings, path, held, first));
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    if (error.body.details?.["reason"] === "delivery_unknown")
      throw new Refusal(error.body.code, error.message, {
        ...error.body,
        details: {
          ...error.body.details,
          idempotency_key: call.key,
          device: route.device,
          thread: route.thread,
        },
      });
    throw await cachedRefusal(error, () => rm(path, { force: true }));
  }
};
