import { readCeilings } from "../core/env-secrets/access.ts";
import { hostId } from "../core/fleet/host-id.ts";
import { VOCABULARIES } from "../core/events/vocabulary.ts";
import { skillHead } from "../device/fleet-read.ts";
import { op_list } from "./index.ts";
import type { Hello } from "../link/link.ts";
import { define } from "./define.ts";
import { inputs } from "./fields.ts";

export function catalogOps() {
  const catalog = {
    access: "read",
    retry: "read",
    mutation: null,
    carries: "both",
    internal: false,
  } as const;

  const harnesses = define(
    {
      ...catalog,
      name: "harnesses",
      description: "List harnesses and available surfaces.",
      input: inputs.harnesses,
    },
    async ({ settings, name, runtime }, params) =>
      runtime.listHarnesses(settings, await runtime.resolveMachine(settings, name), params),
  );
  const models = define(
    { ...catalog, name: "models", description: "List a harness's models.", input: inputs.models },
    async ({ settings, name, runtime }, params) =>
      runtime.listModelsOn(
        settings,
        runtime.reachOf(await runtime.resolveMachine(settings, name)),
        params,
      ),
  );
  const hello = define(
    {
      ...catalog,
      name: "hello",
      description: "Report the link version and supported operations.",
      carries: "neither",
      // The Link's handshake, asked by a caller's link before its first call: no face offers it.
      internal: true,
      input: inputs.hello,
    },
    async ({ settings }): Promise<Hello> => {
      const [skill_head, host_id, ceilings] = await Promise.all([
        skillHead(settings),
        hostId(settings),
        readCeilings(settings),
      ]);
      return {
        link: 1,
        ops: op_list().map((op) => op.name),
        access: ceilings.access,
        preset_ceiling: ceilings.preset_ceiling,
        host_id,
        vocabularies: [...VOCABULARIES],
        secrets: true,
        ...(skill_head === undefined ? {} : { skill_head }),
      };
    },
  );
  return { harnesses, models, hello };
}
