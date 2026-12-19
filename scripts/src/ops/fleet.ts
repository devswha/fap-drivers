import { LOCAL } from "../device/reach.ts";
import { listDevices } from "../device/roster.ts";
import { define } from "./define.ts";
import { inputs } from "./fields.ts";

export function fleetOps() {
  const read = {
    access: "read",
    retry: "read",
    mutation: null,
    carries: "neither",
    internal: false,
  } as const;

  const fleet_local = define(
    {
      ...read,
      name: "fleet_local",
      description: "Read one device's fleet rows.",
      internal: true,
      input: inputs.fleet_local,
    },
    async ({ settings, name, runtime }, params) => {
      const device = runtime.reachOf(await runtime.resolveMachine(settings, name));
      return device === LOCAL
        ? runtime.fleetLocal(settings, params)
        : runtime.fleetOn(settings, device, params);
    },
  );
  const fleet = define(
    { ...read, name: "fleet", description: "Read a fleet snapshot.", input: inputs.fleet },
    ({ settings, clock, runtime }, params) =>
      runtime.fleetSnapshot(settings, { ...params, ...clock }),
  );
  const devices = define(
    {
      ...read,
      name: "devices",
      description: "List the devices available for threads.",
      input: inputs.devices,
    },
    ({ settings }) => listDevices(settings),
  );
  return { fleet, fleet_local, devices };
}
