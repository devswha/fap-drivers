import { mkdir, readdir, rm } from "node:fs/promises";
import { checkPublication, writeText } from "../core/redaction/publication.ts";
import { join } from "node:path";
import { asText, hasCode } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import { describe, frontmatter } from "./frontmatter.ts";

export type Handover =
  | "all"
  | "none"
  | {
      readonly include?: readonly string[];
      readonly exclude?: readonly string[];
      readonly roots?: readonly string[];
    };

export type HandedSkill = { readonly name: string; readonly path: string };
export type DescribedSkill = HandedSkill & { readonly description: string };
export type Skipped = { readonly path: string; readonly reason: string };

export type Discovered = {
  readonly skills: readonly DescribedSkill[];
  readonly skipped: readonly Skipped[];
};

const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const readSkill = async (
  root: string,
  folder: string,
): Promise<DescribedSkill | Skipped | undefined> => {
  const path = join(root, folder);
  const file = Bun.file(join(path, "SKILL.md"));
  if (!(await file.exists())) return undefined;
  const meta = frontmatter(await file.text());
  if (typeof meta === "string") return { path, reason: meta };
  const name = asText(meta["name"]) ?? folder;
  const description = describe(meta);
  if (!SKILL_NAME.test(name)) return { path, reason: `unusable name "${name}"` };
  if (description === "") return { path, reason: "no description" };
  return { name, path, description };
};

const listRoot = async (root: string): Promise<string[] | undefined> => {
  try {
    return (await readdir(root)).sort();
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return undefined;
    throw error;
  }
};

// When two roots hold a skill of the same name, the earlier root wins, as it does in omo.
export const discover = async (roots: readonly string[]): Promise<Discovered> => {
  const found = new Map<string, DescribedSkill>();
  const skipped: Skipped[] = [];
  for (const root of roots) {
    const folders = await listRoot(root);
    if (folders === undefined) {
      skipped.push({ path: root, reason: "root not found" });
      continue;
    }
    for (const skill of await Promise.all(folders.map((folder) => readSkill(root, folder)))) {
      if (skill === undefined) continue;
      if ("reason" in skill) skipped.push(skill);
      else if (!found.has(skill.name)) found.set(skill.name, skill);
    }
  }
  return { skills: [...found.values()], skipped };
};

// The caller names the skills that must never be handed over (this SDK's own and omo-agy's):
// a child that could start more children of the same kind would recurse.
export const choose = (
  discovered: Discovered,
  handover: Handover,
  own: readonly string[],
): readonly DescribedSkill[] => {
  if (handover === "none") return [];
  const options = handover === "all" ? {} : handover;
  const byName = new Map(discovered.skills.map((skill) => [skill.name, skill]));
  const unknown = (options.include ?? []).filter((name) => !byName.has(name));
  if (unknown.length > 0) {
    throw new Refusal("invalid_arguments", `No skill named ${unknown.join(", ")} to hand over.`, {
      details: { available: [...byName.keys()] },
    });
  }
  const excluded = new Set([...own, ...(options.exclude ?? [])]);
  return discovered.skills.filter(
    (skill) => !excluded.has(skill.name) && (options.include?.includes(skill.name) ?? true),
  );
};

// agy refuses a workspace manifest that points outside the workspace and does not follow a
// linked skill folder, so each skill is handed over as a real folder holding a pointer.
const pointer = (skill: DescribedSkill): string =>
  [
    "---",
    `name: ${skill.name}`,
    `description: ${JSON.stringify(skill.description)}`,
    "---",
    "",
    `This entry points to a skill kept elsewhere. Read \`${join(skill.path, "SKILL.md")}\` now`,
    `and follow it. Resolve every relative path it mentions against \`${skill.path}\`.`,
    "",
  ].join("\n");

export const writePointerSkills = async (
  dir: string,
  chosen: readonly DescribedSkill[],
): Promise<void> => {
  await rm(join(dir, ".agents"), { recursive: true, force: true });
  for (const skill of chosen) {
    const folder = join(dir, ".agents", "skills", skill.name);
    checkPublication(folder);
    await mkdir(folder, { recursive: true });
    await writeText(join(folder, "SKILL.md"), pointer(skill));
  }
};
