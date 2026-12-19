import type { Json } from "../core/files.ts";
import { parseOrigin } from "../core/origin.ts";
import { Refusal } from "../core/result.ts";
import { selecting } from "../core/writers.ts";
import { define } from "./define.ts";
import { inputs } from "./fields.ts";
import { accepted, parseInput } from "./parse.ts";

// The machine is chosen before the harness, on the client the call is made on, so a create that
// still names one is told where the name goes. An origin is read as a stored one is.
const createParams = (json: Json) => {
  if ("device" in json) {
    throw new Refusal("invalid_arguments", "thread_create takes no device parameter.", {
      next_action: "Call device(name).thread_create.",
      details: { unknown: ["device"], accepted: accepted(inputs.thread_create) },
    });
  }
  const params = parseInput(inputs.thread_create, json);
  return params.origin === undefined ? params : { ...params, origin: parseOrigin(params.origin) };
};

export const createOp = () =>
  define(
    {
      name: "thread_create",
      description: "Create a thread.",
      input: inputs.thread_create,
      parse: createParams,
      access: "operate",
      retry: "write",
      mutation: "create",
      carries: "both",
      internal: false,
    },
    ({ settings, name, runtime }, params) =>
      selecting(
        settings.stateDir,
        async () => {
          const place = await runtime.createMachine(settings, name);
          const placement = place.machine;
          return runtime.createThread(
            { ...settings, createPlace: place },
            params,
            placement.kind === "here" ? undefined : (placement.reach ?? placement.name),
          );
        },
        true,
      ),
  );
