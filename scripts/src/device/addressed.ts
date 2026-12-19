import { mkdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Settings } from "../core/env.ts";
import { admitAsync, handedCheck, refuseOtherValues } from "../core/handed.ts";
import { isRecord, readJson, writeJson, type Json } from "../core/files.ts";
import {
  addressedCall,
  conflict,
  fingerprint,
  recordedKey,
  publishedSend,
  type Call,
} from "../core/idempotency.ts";
import {
  cached,
  cachedRefusal,
  finalizeReceipt,
  receiptFrom,
  Refusal,
  settle,
  type Result,
} from "../core/result.ts";
import { isThreadId } from "../core/ids.ts";
import { readRecord, threadPath } from "../core/store.ts";
import { indexReceipt } from "../core/receipt-index.ts";
import { callOn } from "./remote.ts";
import { deliveryUnknown } from "./omo-outcome.ts";
import { takePointerLock } from "./pointers.ts";
import { LOCAL } from "./reach.ts";
import { routeOf, routeOn, type Route } from "./route.ts";
import { type ToolsRoute } from "./tools-calls.ts";
import { requireTools } from "./tools-port.ts";
import { toolsRouteOf } from "./tools-route.ts";

type Address = {
  readonly thread: string;
  readonly all_scope?: boolean;
  readonly idempotency_key?: string;
};
type Policy<D, T> = {
  readonly op: string;
  readonly reach: (device: string, first: Json) => D;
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
// the key was first used) can only resolve to a thread starting with it. Any other address is a
// name, which may resolve to any thread, however its letters read.
const resolves = (address: string, byId: boolean, resolved: string): boolean =>
  !byId || resolved.startsWith(address);

// The salted check of the handed values, so a replay with other values is refused by name.
const envOf = (settings: Settings) => {
  const env = handedCheck(settings);
  return env === undefined ? {} : { env };
};

const threadOf = (receipt: Json): unknown =>
  isRecord(receipt["thread"]) ? receipt["thread"]["thread"] : receipt["thread"];

const earlier = async <D extends object, T extends object>(
  settings: Settings,
  path: string,
  call: Call,
  policy: Policy<D, T>,
): Promise<D | T | undefined> => {
  const held = await readJson(path);
  if (!held) return undefined;
  if (held["fingerprint"] !== fingerprint(call)) throw conflict(call);
  refuseOtherValues(settings, held["env"]);
  const stored =
    isRecord(held["first"]) && held["first"]["status"] !== "pending"
      ? held
      : ((await readJson(repairPath(settings, path))) ?? held);
  const { first, device, thread, tools } = stored;
  if (tools === true) requireTools(settings.tools);
  if (isRecord(first) && typeof device === "string" && first["status"] !== "pending")
    return receiptFrom(undefined, undefined, {
      first: tools === true ? policy.tools(first) : policy.reach(device, first),
    });
  if (
    tools !== true &&
    typeof device === "string" &&
    typeof thread === "string" &&
    isRecord(call.params)
  ) {
    try {
      const answer = await callOn(settings, device, "thread_receipt", {
        op: call.op,
        params: { ...call.params, thread, all_scope: true },
      });
      const receipt = answer["receipt"];
      // A receipt counts only for this call's key and for the thread the receiver resolved the
      // address to; any other is no answer.
      if (
        isRecord(receipt) &&
        answer["key"] === call.key &&
        typeof answer["thread"] === "string" &&
        threadOf(receipt) === answer["thread"] &&
        resolves(thread, held["by_id"] === true || isThreadId(thread), answer["thread"])
      ) {
        const found = policy.reach(device, { ...receipt, device });
        return cached(found, () => storeAnswer(settings, path, held, found));
      }
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
    }
  }
  if (isRecord(first) && typeof device === "string")
    return tools === true ? policy.tools(first) : policy.reach(device, first);
  throw deliveryUnknown(
    new Refusal("device_unavailable", "The first call has no confirmed receipt.", {
      details: { thread, device, idempotency_key: call.key },
    }),
  );
};

const foreign = async <D extends object, T extends object>(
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
    fingerprint: fingerprint(call),
    device: route.device,
    thread: route.thread,
    by_id: !("kind" in route) && (route.pointer !== undefined || isThreadId(route.thread)),
    tools: "kind" in route,
    ...envOf(settings),
  };
  await writeJson(path, held);
  try {
    const first = await dispatch();
    return cached(first, () => storeAnswer(settings, path, held, first));
  } catch (error) {
    if (!(error instanceof Refusal) || error.body.details?.["reason"] === "delivery_unknown")
      throw error;
    throw await cachedRefusal(error, () => rm(path, { force: true }));
  }
};

export const routesFor =
  (settings: Settings, name: string) =>
  <P extends Address, L extends object, D extends object, T extends object>(
    parse: () => P,
    local: (params: P) => Promise<L>,
    remote: (route: Route, params: P) => Promise<D>,
    tools: (route: ToolsRoute, params: P) => Promise<T>,
    policy?: Policy<D, T>,
    // A call that can publish caller data or start a runner is admitted with what it carries.
    input?: unknown,
  ): Promise<Result<L | D | T>> => {
    const run = async (): Promise<L | D | T> => {
      const params = parse();
      const here = name === LOCAL;
      const call = policy && addressedCall(policy.op, params);
      const id =
        call &&
        new Bun.CryptoHasher("sha256")
          .update(JSON.stringify([settings.workspace, name, call.op, call.key]))
          .digest("hex");
      const dir = join(settings.stateDir, "forwarded-keys");
      const path = join(dir, id ?? "");
      if (call && policy) {
        if (await readJson(path)) {
          const unlock = await takePointerLock(settings.stateDir, `request-${id}`);
          const prior = await finalizeReceipt(
            async () => ({ value: await earlier(settings, path, call, policy) }),
            unlock,
          );
          if (prior.value)
            return prior.warning ? { ...prior.value, warning: prior.warning } : prior.value;
        }
        if (!params.thread.includes("/")) {
          const made = await recordedKey(settings.stateDir, call);
          if (made) {
            const owner = await readRecord(threadPath(settings.stateDir, made.thread));
            if (here || owner?.device === name || owner?.device_name === name) return local(params);
          }
        }
      }
      const target = async () =>
        (await toolsRouteOf(settings, params.thread, params.all_scope)) ??
        (here
          ? routeOf(settings, params.thread, params.all_scope)
          : routeOn(settings, name, params.thread, params.all_scope));
      let route: Route | ToolsRoute | undefined;
      try {
        route = await target();
      } catch (error) {
        if (
          here &&
          call?.op === "thread_send" &&
          error instanceof Refusal &&
          error.body.code === "not_found" &&
          (await publishedSend(settings.stateDir, call))
        )
          return local(params);
        throw error;
      }
      if (!route) return local(params);
      if (
        here &&
        call?.op === "thread_send" &&
        !params.thread.includes("/") &&
        (await publishedSend(settings.stateDir, call, true))
      )
        return local(params);
      const dest = route;
      const dispatch = () => ("kind" in dest ? tools(dest, params) : remote(dest, params));
      if (!call || !policy) return dispatch();
      await mkdir(dir, { recursive: true });
      const release = await takePointerLock(settings.stateDir, `request-${id}`);
      return finalizeReceipt(() => foreign(settings, path, call, policy, dispatch, dest), release);
    };
    return settle(() => (input === undefined ? run() : admitAsync(settings, [name, input], run)));
  };
