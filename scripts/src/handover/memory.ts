import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Refusal } from "../core/primitives/result.ts";
import { describe, frontmatter } from "./frontmatter.ts";

export type Memory = "auto" | { readonly dirs: readonly string[] };

export type Note = { readonly path: string; readonly description: string };
export type Topic = { readonly folder: string; readonly notes: number };

export type MemoryIndex = {
  readonly dir: string;
  /** Notes under `system/`: the ones omo itself loads into every session. */
  readonly standing: readonly Note[];
  /** Every other note, listed one by one while there are few of them. */
  readonly notes: readonly Note[];
  /** The same notes counted per folder, once there are too many to list. */
  readonly topics: readonly Topic[];
};

export type MemoryPlace = {
  readonly home: string;
  readonly memory_root: string;
  readonly cwd: string;
  readonly memory: Memory;
};

const LIST_LIMIT = 40;

// omo keeps one memory per project folder, named `<folder name>-<first 8 hex of sha256(real
// path)>`, with the notes in its `repo` folder.
const memoryKey = (path: string): string =>
  `${basename(path)}-${new Bun.CryptoHasher("sha256").update(path).digest("hex").slice(0, 8)}`;

const ancestors = (path: string): string[] => {
  const parent = dirname(path);
  return parent === path ? [path] : [path, ...ancestors(parent)];
};

// A cwd on another machine (a relay thread) has no memory here, so only the home is looked up.
export const memoryDirs = (place: MemoryPlace): string[] => {
  const local = statSync(place.cwd, { throwIfNoEntry: false })?.isDirectory() === true;
  const near = local ? ancestors(realpathSync(place.cwd)) : [];
  const folders = new Set([...near, realpathSync(place.home)]);
  const found = [...folders]
    .map((folder) => join(place.memory_root, memoryKey(folder), "repo"))
    .filter((dir) => existsSync(dir));
  if (place.memory === "auto") return found;
  const missing = place.memory.dirs.filter((dir) => !existsSync(dir));
  if (missing.length === 0) return [...new Set([...place.memory.dirs, ...found])];
  throw new Refusal("invalid_arguments", `No memory folder at ${missing.join(", ")}.`);
};

const noteOf = async (dir: string, path: string): Promise<Note> => ({
  path: join(dir, path),
  description: describe(frontmatter(await Bun.file(join(dir, path)).text())),
});

const countByFolder = (paths: readonly string[]): Topic[] => {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const folder = dirname(path);
    counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return [...counts].map(([folder, notes]) => ({ folder, notes }));
};

export const indexMemory = async (dir: string): Promise<MemoryIndex> => {
  const paths = (
    await Array.fromAsync(new Bun.Glob("{system,reference,people}/**/*.md").scan({ cwd: dir }))
  ).sort();
  const standingPaths = paths.filter((path) => path.startsWith("system/"));
  const rest = paths.filter((path) => !path.startsWith("system/"));
  const listed = rest.length <= LIST_LIMIT;
  return {
    dir,
    standing: await Promise.all(standingPaths.map((path) => noteOf(dir, path))),
    notes: listed ? await Promise.all(rest.map((path) => noteOf(dir, path))) : [],
    topics: listed ? [] : countByFolder(rest),
  };
};
