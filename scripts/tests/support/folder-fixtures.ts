import { lstatSync, mkdirSync, readlinkSync, writeFileSync } from "node:fs";
import { rename, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { MoveDeps } from "../../src/core/thread-store/folder-move.ts";
import { configPair, statePair } from "../../src/core/env-secrets/folders.ts";

export const NOW = Date.parse("2026-12-12T00:00:00Z");

/** Real renames and links, a process table where every pid is `alive`, and what is said kept. */
export const depsWith = (overrides: Partial<MoveDeps> = {}, alive = false) => {
  const said: string[] = [];
  const deps: MoveDeps = {
    liveness: { alive: () => alive, startedAt: () => Promise.resolve(undefined), now: () => NOW },
    rename,
    symlink: (target, path) => symlink(target, path),
    say: (line) => said.push(line),
    ...overrides,
  };
  return { said, deps };
};

export const put = (path: string, text = "{}"): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

/** An old state folder holding thread t1, whose runner left `lock` behind, and an old config. */
export const oldFolders = (home: string, lock: object): void => {
  put(join(statePair(home).before, "threads", "t1", "runner.1.json"), JSON.stringify(lock));
  mkdirSync(join(configPair(home).before, "drivers"), { recursive: true });
  put(join(configPair(home).before, "links.json"));
};

export const linkOf = (path: string): string =>
  lstatSync(path).isSymbolicLink() ? readlinkSync(path) : "not a link";
