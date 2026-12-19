import { createThread, type Created } from "../core/create.ts";
import type { Settings, ToolsSettings } from "../core/env.ts";
import type { Json } from "../core/files.ts";
import { followEvents } from "../core/follow.ts";
import { settle } from "../core/result.ts";
import { localLink } from "../link/local.ts";
import { linkTo } from "../link/link.ts";
import { inputs } from "../ops/fields.ts";
import { parseInput } from "../ops/parse.ts";
import { routesFor } from "./addressed.ts";
import type { DeviceCalls, Made } from "./client-types.ts";
import { createMachine } from "./create-machine.ts";
import { decodeAs, decodeRead, decodeSent } from "./decode.ts";
import { fleetLocal, fleetOn, fleetSnapshot } from "./fleet.ts";
import { listHarnesses } from "./harnesses.ts";
import { sentPolicy, updatePolicy } from "./key-policy.ts";
import { reachOf, resolveMachine } from "./machines.ts";
import { listModelsOn } from "./models.ts";
import { LOCAL } from "./reach.ts";
import { lookupReceipt } from "./receipt-lookup.ts";
import { closeOnDevice, forward } from "./route.ts";
import { selectThread } from "./selection.ts";
import { deviceEvents } from "./streams.ts";
import { listKnown, listOnDevice, type DeviceThread } from "./threads.ts";
import type { ToolsCreated } from "./tools-port.ts";
import { refuseEvents } from "./tools-route.ts";

export type { DeviceCalls, DeviceClient, Made } from "./client-types.ts";

// Registry metadata is also read by the reach itself. Supply its implementations here so
// reading a wire policy does not initialize the client that will perform the call.
export const runtime = {
  createThread,
  createMachine,
  routesFor,
  decodeAs,
  decodeRead,
  decodeSent,
  sentPolicy,
  updatePolicy,
  lookupReceipt,
  forward,
  closeOnDevice,
  listKnown,
  listOnDevice,
  listModelsOn,
  listHarnesses,
  fleetLocal,
  fleetOn,
  fleetSnapshot,
  resolveMachine,
  reachOf,
};

/**
 * The calls scoped to the machine `name`. Every call returns `{ kind: "ok", ... }` or
 * `{ kind: "error", error }` and parses its parameters with the parser the CLI uses. On this
 * machine a thread is local first and a device thread it created second; on another machine a
 * thread is that machine's, and `<device>/<thread>` names its machine from either.
 */
export function deviceCalls(
  settings: ToolsSettings,
  name: typeof LOCAL,
  bound?: boolean,
): DeviceCalls<Created | ToolsCreated, true>;
export function deviceCalls(settings: ToolsSettings, name: string): DeviceCalls<Made, true>;
export function deviceCalls(
  settings: Settings,
  name: typeof LOCAL,
  bound?: boolean,
): DeviceCalls<Created>;
export function deviceCalls(settings: Settings, name: string): DeviceCalls<Created | DeviceThread>;
export function deviceCalls(
  settings: Settings,
  name: string,
  bound = name !== LOCAL,
): DeviceCalls<Made, boolean> {
  const link = localLink(settings, { name, bound });
  // `hello` describes the machine that runs it, so another machine's is asked of that machine.
  const helloThere = async (json: Json) => {
    const machine = await settle(async () => ({
      reach: reachOf(await resolveMachine(settings, name)),
    }));
    return machine.kind === "error" ? machine : linkTo(settings, machine.reach).call("hello", json);
  };
  return {
    call: (op, json) => (op === "hello" && name !== LOCAL ? helloThere(json) : link.call(op, json)),
    harnesses: (params = {}) => link.call("harnesses", params),
    models: (params) => link.call("models", params),
    thread_create: (params) => link.call("thread_create", params),
    thread_list: (params = {}) => link.call("thread_list", params),
    thread_read: (params) => link.call("thread_read", params),
    thread_send: (params) => link.call("thread_send", params),
    thread_interrupt: (params) => link.call("thread_interrupt", params),
    thread_close: (params) => link.call("thread_close", params),
    thread_rename: (params) => link.call("thread_rename", params),
    thread_set_model: (params) => link.call("thread_set_model", params),
    thread_set_reasoning: (params) => link.call("thread_set_reasoning", params),
    install: (params = {}) => link.call("install", params),
    fleet_local: (params = {}) => link.call("fleet_local", params),
    events: async function* (params) {
      const parsed = parseInput(inputs.events, params);
      const route = await selectThread(settings, name, parsed.thread, parsed.all_scope, bound);
      if ("kind" in route) await refuseEvents(settings, route, parsed.all_scope);
      else if ("local" in route) yield* followEvents(settings, { ...parsed, thread: route.local });
      else yield* deviceEvents(settings, { ...route, allScope: parsed.all_scope === true }, parsed);
    },
  };
}
