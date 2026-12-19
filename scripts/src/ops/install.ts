import { installSkill } from "../device/install.ts";
import { define } from "./define.ts";
import { inputs } from "./fields.ts";

export function installOps() {
  const install = define(
    {
      name: "install",
      description: "Install the skill on a device.",
      access: "full",
      retry: "write",
      mutation: null,
      carries: "neither",
      internal: false,
      input: inputs.install,
    },
    async ({ settings, name, runtime }, params) =>
      installSkill(settings, runtime.reachOf(await runtime.resolveMachine(settings, name)), params),
  );
  return { install };
}
