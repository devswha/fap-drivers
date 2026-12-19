import type { Created } from "./core/create/create.ts";
import type { Settings, ToolsSettings } from "./core/env-secrets/env.ts";
import type { ListParams } from "./core/calls/manage.ts";
import type { Json } from "./core/disk/files.ts";
import { ops } from "./ops/index.ts";
import { watchAll } from "./link/follow.ts";
import { linkTo, type Subscribe } from "./link/link.ts";
import type { FleetParams } from "./device/fleet.ts";
import { fleetEvents, type FleetStreamParams } from "./core/fleet/fleet-stream.ts";
import { deviceCalls, type DeviceCalls, type DeviceClient, type Made } from "./device/client.ts";
import type { DeviceThread } from "./device/create-on-device.ts";
import type { ToolsCreated } from "./device/tools-port.ts";
import { LOCAL } from "./device/reach.ts";
import { threadPort } from "./port.ts";

// The client the SDK's connect() returns, built from settings already resolved.

const assemble = <HereMade, FarMade, Tooled extends boolean>(
  settings: Settings,
  calls: DeviceCalls<HereMade, Tooled>,
  bound: DeviceCalls<HereMade, Tooled>,
  far: (name: string) => DeviceCalls<FarMade, Tooled>,
) => {
  const here: DeviceClient<HereMade, Tooled> = { name: LOCAL, ...bound };
  const link = linkTo(settings, LOCAL, { top: true });
  const top = {
    ...calls,
    call: (op: string, json: Json) => link.call(op, json),
    /** This machine's threads, then the device threads it created, as their devices see them. */
    thread_list: (params: ListParams = {}) => link.call("thread_list", params),
  };
  return {
    settings,
    ...top,
    /** This machine's client. */
    here,
    /** The client of one machine: its harnesses, its models and the threads created on it. */
    device: (name: string): DeviceClient<HereMade | FarMade, Tooled> =>
      name === LOCAL ? here : { name, ...far(name) },
    /** The machines a thread can be placed on: the reach's roster merged with the relay's. */
    devices: () => link.call("devices", {}),
    /** Every harness thread on every reachable machine, with timing, lineage and freshness. */
    fleet: (params: FleetParams = {}) => {
      const { now, timer, ...wire } = params;
      const clock = {
        ...(now === undefined ? {} : { now }),
        ...(timer === undefined ? {} : { timer }),
      };
      return linkTo(settings, LOCAL, { top: true, clock }).call("fleet", wire);
    },
    /** The fleet as it changes: a snapshot first, then ordered changes. Throws a refusal. */
    fleet_events: (params: FleetStreamParams = {}) => {
      const { machines, include_archived, timeout_ms, ...pacing } = params;
      const wire = ops.fleet.parse({ machines, include_archived, timeout_ms });
      return fleetEvents(settings, { ...pacing, ...wire });
    },
    /** One of this machine's threads through its Link: `{ kind: "cursor", seq }`, then its events. */
    subscribe: (params: Subscribe) => link.subscribe(params),
    /** Every thread of the state folder and every open device pointer, line by line, until `signal`. */
    watch_all: (signal?: AbortSignal) => watchAll(settings, signal),
    /** These threads, local and device, as the thread port omo's relay helpers take. */
    threadPort: () => threadPort(top),
  } as const;
};

export type Harness = ReturnType<typeof assemble<Created, Created | DeviceThread, false>>;
/** A client connected with the caller's thread tools: `omo` threads go through those tools. */
export type ToolsHarness = ReturnType<typeof assemble<Created | ToolsCreated, Made, true>>;

/** The client over resolved settings; connect() resolves them from its options first. */
export function clientOf(settings: ToolsSettings): ToolsHarness;
export function clientOf(settings: Settings): Harness;
export function clientOf(settings: Settings): Harness | ToolsHarness {
  const { tools } = settings;
  if (tools === undefined) {
    return assemble(
      settings,
      deviceCalls(settings, LOCAL),
      deviceCalls(settings, LOCAL, true),
      (name) => deviceCalls(settings, name),
    );
  }
  const tooled: ToolsSettings = { ...settings, tools };
  return assemble(tooled, deviceCalls(tooled, LOCAL), deviceCalls(tooled, LOCAL, true), (name) =>
    deviceCalls(tooled, name),
  );
}
