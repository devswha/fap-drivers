import { resolve } from "node:path";
import type { Driver } from "../../driver-kit/contract.ts";
import { choose, discover, type HandedSkill } from "../../handover/skills.ts";
import type { Settings } from "../env-secrets/env.ts";
import { OLD_SKILL } from "../primitives/host-names.ts";
import { Refusal } from "../primitives/result.ts";
import { skillsLine } from "../turn-runner/first-message.ts";
import type { CreateInput } from "./create-params.ts";
import { machineDefaults } from "./machine-defaults.ts";

// Skills that start harness children themselves are never handed to one.
export const OWN_SKILLS = ["fap-drivers", OLD_SKILL, "omo-agy"];

export const activation = async (
  settings: Settings,
  input: CreateInput,
  target: { driver: Driver; local: boolean; handed: readonly HandedSkill[] },
) => {
  if (input.prompt === undefined && input.content === undefined) return {};
  const defaults =
    target.local && input.defaults !== false
      ? await machineDefaults(settings.home, target.driver.id)
      : {};
  const skills = [...new Set([...(defaults.skills ?? []), ...(input.skills ?? [])])];
  const handover = input.handover ?? "all";
  const native = target.driver.capabilities.handover === "native";
  // Native harnesses receive no handover index, but a local one can still read installed files.
  const available =
    native && target.local && skills.length && handover !== "none"
      ? choose(
          await discover((typeof handover === "object" && handover.roots) || settings.skillRoots),
          handover,
          OWN_SKILLS,
        )
      : target.handed;
  const paths = new Map(available.map(({ name, path }) => [name, resolve(path, "SKILL.md")]));
  const unknown = skills.filter(
    (name) => !paths.has(name) && (!native || defaults.skills?.includes(name)),
  );
  if (unknown.length) {
    throw new Refusal("invalid_arguments", `skills names ${unknown.join(", ")}: not handed over.`, {
      details: { handed_over: [...paths.keys()] },
    });
  }
  return {
    ...(skills.length > 0 && {
      skills,
      skill_line: skillsLine(
        skills.map((name) => {
          const path = paths.get(name);
          return path !== undefined && target.local ? `${name} (${path})` : name;
        }),
      ),
    }),
    ...(defaults.skills && { default_skills: defaults.skills }),
    ...(defaults.preamble && { preamble: defaults.preamble }),
  };
};
