import type { Created } from "./core/create.ts";
import type { Settings, ToolsSettings } from "./core/env.ts";
import type { ListParams } from "./core/manage.ts";
import { settle } from "./core/result.ts";
import { fleetParams, listParams } from "./core/wire.ts";
import { fleetSnapshot, type FleetParams } from "./device/fleet.ts";
import { fleetEvents, type FleetStreamParams } from "./core/fleet-stream.ts";
import { deviceCalls, type DeviceCalls, type DeviceClient, type Made } from "./device/client.ts";
import type { DeviceThread } from "./device/threads.ts";
import type { ToolsCreated } from "./device/tools-port.ts";
import { LOCAL } from "./device/reach.ts";
import { listDevices } from "./device/roster.ts";
import { listKnown } from "./device/threads.ts";
import { threadPort } from "./port.ts";

// The client the SDK's connect() returns, built from settings already resolved.

const assemble = <HereMade, FarMade, Tooled extends boolean>(
  settings: Settings,
  calls: DeviceCalls<HereMade, Tooled>,
  far: (name: string) => DeviceCalls<FarMade, Tooled>,
) => {
  const here: DeviceClient<HereMade, Tooled> = { name: LOCAL, ...calls };
  const top = {
    ...calls,
    /** This machine's threads, then the device threads it created, as their devices see them. */
    thread_list: (params: ListParams = {}) => settle(() => listKnown(settings, listParams(params))),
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
    devices: () => settle(() => listDevices(settings)),
    /** Every harness thread on every reachable machine, with timing, lineage and freshness. */
    fleet: (params: FleetParams = {}) =>
      settle(() => {
        // A clock is injected only in this process; it never arrives over the wire.
        const { now, timer, ...wire } = params;
        return fleetSnapshot(settings, {
          ...fleetParams(wire),
          ...(now === undefined ? {} : { now }),
          ...(timer === undefined ? {} : { timer }),
        });
      }),
    /** The fleet as it changes: a snapshot first, then ordered changes. Throws a refusal. */
    fleet_events: (params: FleetStreamParams = {}) => {
      const { machines, include_archived, timeout_ms, ...pacing } = params;
      const wire = fleetParams({ machines, include_archived, timeout_ms });
      return fleetEvents(settings, { ...pacing, ...wire });
    },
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
    return assemble(settings, deviceCalls(settings, LOCAL), (name) => deviceCalls(settings, name));
  }
  const tooled: ToolsSettings = { ...settings, tools };
  return assemble(tooled, deviceCalls(tooled, LOCAL), (name) => deviceCalls(tooled, name));
}
