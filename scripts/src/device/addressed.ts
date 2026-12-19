import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Settings } from "../core/env-secrets/env.ts";
import { admitAsync } from "../core/calls/handed.ts";
import { readJson } from "../core/disk/files.ts";
import {
  addressedCall,
  recordedKey,
  publishedSend,
  type Call,
} from "../core/receipts/idempotency.ts";
import {
  cached,
  finalizeReceipt,
  Refusal,
  settle,
  type Result,
} from "../core/primitives/result.ts";
import { readRecord, threadPath } from "../core/thread-store/store.ts";
import { takePointerLock } from "./pointer-lock.ts";
import { LOCAL } from "./reach.ts";
import { absentOnDevice, type Route } from "./route.ts";
import { type ToolsRoute } from "./tools-calls.ts";
import { selectThread, type Selected } from "./selection.ts";
import { parseAddress, requireWholeId } from "../core/thread-store/target.ts";
import { withOperation } from "../core/receipts/operation.ts";
import { selecting } from "../core/process/writers.ts";
import { earlier, foreign, type Policy } from "./forward-receipts.ts";

type Address = {
  readonly thread: string;
  readonly all_scope?: boolean;
  readonly idempotency_key?: string;
};
export const routesFor =
  (settings: Settings, name: string, bound = name !== LOCAL) =>
  <P extends Address, L extends object, D extends object, T extends object>(
    parse: () => P,
    local: (params: P, place: Settings) => Promise<L>,
    remote: (route: Route, params: P) => Promise<D>,
    tools: (route: ToolsRoute, params: P) => Promise<T>,
    policy?: Policy<D, T>,
    // A call that can publish caller data or start a runner is admitted with what it carries.
    input?: unknown,
  ): Promise<Result<L | D | T>> => {
    // Admitted (handed.ts) before any side effect. The lookup holds the selection lease
    // (writers.ts) until the call owns its thread or pointer; a keyed call's caller lease keeps it
    // (writers.ts `admit`).
    const run = () =>
      selecting(settings.stateDir, async (): Promise<L | D | T> => {
        const params = parse();
        if (settings.received !== undefined) {
          if (settings.received === "exact") requireWholeId(params.thread);
          return local(params, settings);
        }
        parseAddress(params.thread);
        const here = name === LOCAL;
        const call = policy && addressedCall(policy.op, params);
        const idFor = (request: Call) =>
          new Bun.CryptoHasher("sha256")
            .update(JSON.stringify([settings.workspace, name, request.op, request.key]))
            .digest("hex");
        const id = call && idFor(call);
        const dir = join(settings.stateDir, "forwarded-keys");
        const path = join(dir, id ?? "");
        // A keyed call is one operation (operation.ts) from its lookup of an earlier call's entry
        // through its re-route, dispatch, store and unlock: a device idle never falls between.
        const decide = async (): Promise<L | D | T> => {
          if (call && policy) {
            if (await readJson(path)) {
              const prior = await withOperation(settings, { caller: true }, async () => {
                const unlock = await takePointerLock(settings.stateDir, `request-${id}`);
                return finalizeReceipt(
                  async () => ({ value: await earlier(settings, path, call, policy) }),
                  unlock,
                );
              });
              if (prior.value)
                return prior.warning ? { ...prior.value, warning: prior.warning } : prior.value;
            }
            if (!params.thread.includes("/")) {
              const made = await recordedKey(settings.stateDir, call);
              if (made) {
                const owner = await readRecord(threadPath(settings.stateDir, made.thread));
                if (here || owner?.device === name || owner?.device_name === name)
                  return local(params, settings);
              }
            }
          }
          let route: Selected;
          try {
            route = await selectThread(settings, name, params.thread, params.all_scope, bound);
          } catch (error) {
            if (
              here &&
              call?.op === "thread_send" &&
              error instanceof Refusal &&
              error.body.code === "not_found" &&
              (await publishedSend(settings.stateDir, call))
            )
              return local(params, settings);
            throw error;
          }
          if ("local" in route) {
            const place = route.local.startsWith("local/")
              ? {
                  ...settings,
                  selected: { asked: params.thread, id: requireWholeId(route.local.slice(6)) },
                }
              : settings;
            return local(params, place);
          }
          if (
            here &&
            call?.op === "thread_send" &&
            !params.thread.includes("/") &&
            (await publishedSend(settings.stateDir, call, true))
          )
            return local(params, settings);
          const dest = route;
          const wire =
            policy?.op === "thread_send" &&
            !params.idempotency_key &&
            ("kind" in dest || dest.relay !== undefined)
              ? { ...params, idempotency_key: Bun.randomUUIDv7() }
              : params;
          const keyed = call ?? (policy && addressedCall(policy.op, wire));
          const requestId = keyed && idFor(keyed);
          const dispatch = (to: Route | ToolsRoute): Promise<D | T> => {
            const invoke = () => ("kind" in to ? tools(to, wire) : remote(to, wire));
            if (!keyed || !policy || !requestId) return invoke();
            const record = join(dir, requestId);
            const sent = foreign(settings, record, keyed, policy, invoke, to);
            // A key made up here reaches no caller with the receipt, so nothing can ask for its
            // record again; it stays only when the answer was lost and the refusal names the key.
            return call
              ? sent
              : sent.then((receipt) => cached(receipt, () => rm(record, { force: true })));
          };
          const deliver = async () => {
            try {
              return await dispatch(dest);
            } catch (error) {
              if ("kind" in dest || !dest.relay || dest.pointer || !absentOnDevice(error))
                throw error;
              return dispatch({
                kind: "omo-threads",
                device: dest.relay,
                thread: dest.thread,
                byId: dest.byId === true,
              });
            }
          };
          const pointers = dest.pointer === undefined ? [] : [dest.pointer.id];
          if (!keyed || !policy) return withOperation(settings, { pointers }, deliver);
          return withOperation(settings, { caller: true, pointers }, async () => {
            await mkdir(dir, { recursive: true });
            const release = await takePointerLock(settings.stateDir, `request-${requestId}`);
            return finalizeReceipt(deliver, release);
          });
        };
        return call && policy ? withOperation(settings, { caller: true }, decide) : decide();
      });
    return settle(() => (input === undefined ? run() : admitAsync(settings, [name, input], run)));
  };
