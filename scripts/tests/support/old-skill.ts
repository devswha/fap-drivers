import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Reach } from "./reach.ts";

const CLI = join(import.meta.dir, "..", "..", "cli.ts");
const REPOSITORY = join(import.meta.dir, "..", "..", "..");

/**
 * This skill as it was at `revision`, unpacked from `git archive` into `dir`: nothing is written to
 * this repository, and removing `dir` (a rig's dispose does) removes all of it. An archive is no
 * checkout, so its `.git` names no repository: git reports no revision for it, rather than that of
 * a repository `dir` happens to sit in.
 */
export const skillAt = async (revision: string, dir: string): Promise<string> => {
  mkdirSync(dir, { recursive: true });
  await Bun.$`git -C ${REPOSITORY} archive ${revision} | tar -x -C ${dir}`.quiet();
  writeFileSync(join(dir, ".git"), `gitdir: ${join(dir, ".no-repository")}\n`);
  return dir;
};

/** The far home's skill as `cli.ts` is reached there: `$HOME/.agents/skills/omo-harness`. */
export const farSkill = (reach: Reach): string =>
  join(reach.far, ".agents", "skills", "omo-harness");

/**
 * Makes the far home's skill one from before `link serve`: it answers every command this skill
 * answers, and `link` the way an older `cli.ts` answers a command it lacks (its usage on stderr,
 * nothing on stdout, exit code 2).
 */
export const withoutLinkServe = (reach: Reach): void => {
  const skill = farSkill(reach);
  unlinkSync(skill);
  mkdirSync(join(skill, "scripts"), { recursive: true });
  writeFileSync(
    join(skill, "scripts", "cli.ts"),
    [
      'if (process.argv[2] === "link") {',
      '  console.error("usage:\\n  cli.ts call <op> [--device <name>]");',
      "  process.exitCode = 2;",
      `} else await import(${JSON.stringify(CLI)});`,
      "",
    ].join("\n"),
  );
};

/** Writes `~/.config/omo-harness/links.json` under `home`: the pipe command for each device. */
export const writeLinks = (home: string, pipes: Readonly<Record<string, readonly string[]>>) => {
  const path = join(home, ".config", "omo-harness", "links.json");
  mkdirSync(dirname(path), { recursive: true });
  const links = Object.fromEntries(Object.entries(pipes).map(([name, pipe]) => [name, { pipe }]));
  writeFileSync(path, JSON.stringify(links));
};

/** The command a links.json entry runs to reach the far home's skill through the stand-in ssh. */
export const standInCommand = (rigBase: string): readonly string[] => [
  join(rigBase, "reach-bin", "ssh"),
  "far-box",
  `exec bun "$HOME/.agents/skills/omo-harness/scripts/cli.ts" link serve`,
];
