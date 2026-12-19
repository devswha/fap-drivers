import { createThread, type Created } from "../core/create/create.ts";
import type { Settings, ToolsSettings } from "../core/env-secrets/env.ts";
import type { Json } from "../core/disk/files.ts";
import { settle, type Result } from "../core/primitives/result.ts";
import { followEvents } from "../link/follow.ts";
import { localLink } from "../link/local.ts";
import { linkTo } from "../link/link.ts";
import { inputs } from "../ops/fields.ts";
import { op_list } from "../ops/index.ts";
import { parseInput } from "../ops/parse.ts";
import { routesFor } from "./addressed.ts";
import { FLEET_WIDE, type DeviceCalls, type MachineCalls, type Made } from "./client-types.ts";
import { createMachine } from "./create-machine.ts";
import { decodeAs, decodeRead, decodeSent } from "./decode.ts";
import { fleetSnapshot } from "./fleet.ts";
import { fleetLocal, fleetOn } from "./fleet-read.ts";
import { listHarnesses } from "./harnesses.ts";
import { retractPolicy, sentPolicy, updatePolicy } from "./key-policy.ts";
import { reachOf, resolveMachine } from "./machines.ts";
import { listModelsOn } from "./models.ts";
import { LOCAL } from "./reach.ts";
import { lookupReceipt } from "./receipt-lookup.ts";
import { closeOnDevice, forward } from "./route.ts";
import { selectThread } from "./selection.ts";
import { deviceEvents } from "./events.ts";
import type { DeviceThread } from "./create-on-device.ts";
import { listKnown, listOnDevice } from "./threads.ts";
import type { ToolsCreated } from "./tools-port.ts";
import { refuseEvents } from "./tools-route.ts";

export type { DeviceCalls, DeviceClient, Made, Params } from "./client-types.ts";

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
  retractPolicy,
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

const fleetWide: ReadonlySet<string> = new Set(FLEET_WIDE);

// A method per call of one machine's client, each sending its call through `send` (`{}` when given
// nothing). The one signature states the type the filter keeps, which TypeScript cannot follow.
function machineCalls(
  send: (op: string, params: Json) => Promise<Result<object>>,
): MachineCalls<Made, boolean>;
function machineCalls(send: (op: string, params: Json) => Promise<Result<object>>): unknown {
  return Object.fromEntries(
    op_list()
      .filter((op) => !op.internal && !fleetWide.has(op.name))
      .map(({ name }) => [name, (params: Json = {}) => send(name, params)]),
  );
}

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
    ...machineCalls((op, params) => link.call(op, params)),
    call: (op, json) => (op === "hello" && name !== LOCAL ? helloThere(json) : link.call(op, json)),
    // `signal` is the consumer's, never a parameter of the call: a stream it stops ends, a next()
    // still waiting on it included, which an async generator's return() could not reach.
    events: async function* ({ signal, ...params }) {
      const parsed = parseInput(inputs.events, params);
      const route = await selectThread(settings, name, parsed.thread, parsed.all_scope, bound);
      const stops = signal === undefined ? {} : { signal };
      if ("kind" in route) await refuseEvents(settings, route, parsed.all_scope);
      else if ("local" in route)
        yield* followEvents(settings, { ...parsed, thread: route.local, ...stops });
      else
        yield* deviceEvents(
          settings,
          { ...route, allScope: parsed.all_scope === true },
          parsed,
          signal,
        );
    },
  };
}
