import { getConfig, setConfig } from "../core/calls/config-calls.ts";
import { refuseConfig } from "../device/tools-route.ts";
import { operation } from "./define.ts";
import { inputs } from "./fields.ts";

// The agent's own config options of a thread (core/calls/config-calls.ts), here or on its machine.
// Setting a value twice leaves what setting it once does, so a lost answer is asked again.
const shared = { retry: "read", mutation: null, carries: "neither", internal: false } as const;

export function configOps() {
  const thread_config_get = operation(
    {
      ...shared,
      name: "thread_config_get",
      description: "Read the config options a thread's agent offers, with their values.",
      input: inputs.thread_config_get,
      access: "read",
    },
    ({ settings, name, bound, runtime }, parse, input) =>
      runtime.routesFor(settings, name, bound)(
        parse,
        (p, place) => getConfig(place, p),
        (r, p) =>
          runtime.forward(settings, r, "thread_config_get", p, (a) =>
            runtime.decodeAs("configured", r.device, a),
          ),
        (r) => refuseConfig(r),
        undefined,
        input,
      ),
  );
  const thread_config_set = operation(
    {
      ...shared,
      name: "thread_config_set",
      description:
        "Set or release (value: null) one of a thread's agent config options; applies from the next turn.",
      input: inputs.thread_config_set,
      access: "operate",
    },
    ({ settings, name, bound, runtime }, parse, input) =>
      runtime.routesFor(settings, name, bound)(
        parse,
        (p, place) => setConfig(place, p),
        (r, p) =>
          runtime.forward(settings, r, "thread_config_set", p, (a) =>
            runtime.decodeAs("configured", r.device, a),
          ),
        (r) => refuseConfig(r),
        undefined,
        input,
      ),
  );
  return { thread_config_get, thread_config_set };
}
