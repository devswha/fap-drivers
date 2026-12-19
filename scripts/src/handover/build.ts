import { existsSync } from "node:fs";
import { join } from "node:path";
import { renderIndex, renderNative, writeContext, type Context, type Parent } from "./context.ts";
import { indexMemory, memoryDirs, type Memory } from "./memory.ts";
import {
  choose,
  discover,
  writePointerSkills,
  type DescribedSkill,
  type Discovered,
  type Handover,
  type HandedSkill,
  type Skipped,
} from "./skills.ts";

export type { Brief } from "./brief.ts";
export { brief } from "./brief.ts";
export { REPORT_SCHEMA, parseReport, type Report } from "./report.ts";
export type { Parent } from "./context.ts";

export type HandoverMode = "native" | "skill-dir" | "index";

export type HandoverInput = {
  readonly mode: HandoverMode;
  readonly thread_dir: string;
  readonly cwd: string;
  readonly home: string;
  readonly skill_roots: readonly string[];
  readonly memory_root: string;
  readonly memory?: Memory;
  readonly handover?: Handover;
  readonly parent?: Parent;
  /** Skill names never handed over, whatever the options say (the caller passes its own). */
  readonly own_skill_names: readonly string[];
};

export type Handed = {
  readonly handover_dir?: string;
  readonly context?: string;
  readonly skills: readonly HandedSkill[];
  readonly skipped: readonly Skipped[];
  readonly memory_dirs: readonly string[];
};

const handed = (chosen: readonly DescribedSkill[]): readonly HandedSkill[] =>
  chosen.map(({ name, path }) => ({ name, path }));

// A native harness reads omo's memory and skills through omo itself, so it is handed only the
// one thing it cannot learn any other way: who started it. No folder is written for it.
const nativeHandover = (parent: Parent | undefined): Handed => ({
  skills: [],
  skipped: [],
  memory_dirs: [],
  ...(parent === undefined ? {} : { context: renderNative(parent) }),
});

export const buildHandover = async (input: HandoverInput): Promise<Handed> => {
  if (input.mode === "native") return nativeHandover(input.parent);
  const handover = input.handover ?? "all";
  const options = handover === "all" || handover === "none" ? undefined : handover;
  const memory_dirs = memoryDirs({
    home: input.home,
    memory_root: input.memory_root,
    cwd: input.cwd,
    memory: input.memory ?? "auto",
  });
  const memory_skills = memory_dirs
    .map((dir) => join(dir, "skills"))
    .filter((dir) => existsSync(dir));
  const roots = options?.roots ?? [...input.skill_roots, ...memory_skills];
  // "none" skips discovery entirely, so a broken root is not even reported when nothing is
  // handed over from it.
  const discovered: Discovered =
    handover === "none" ? { skills: [], skipped: [] } : await discover(roots);
  const chosen = choose(discovered, handover, input.own_skill_names);
  const context: Context = {
    memory: await Promise.all(memory_dirs.map(indexMemory)),
    memory_root: input.memory_root,
    ...(input.parent === undefined ? {} : { parent: input.parent }),
  };
  // An index harness gets the rule as text, which thread_create keeps in the thread folder where
  // every runner reads it, so no handover folder is written for it.
  if (input.mode === "index") {
    return {
      context: renderIndex(context, chosen),
      skills: handed(chosen),
      skipped: discovered.skipped,
      memory_dirs,
    };
  }
  const handover_dir = join(input.thread_dir, "handover");
  await writePointerSkills(handover_dir, chosen);
  await writeContext(handover_dir, context);
  return { handover_dir, skills: handed(chosen), skipped: discovered.skipped, memory_dirs };
};
