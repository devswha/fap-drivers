import { existsSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { hasCode } from "../disk/files.ts";
import { OLD_SKILL } from "../primitives/host-names.ts";

// The state folder (threads) and the config folder (drivers/, links.json, access.json, the Claude
// Agent SDK) are named after the skill. Until a call has moved them (folder-move.ts), a machine
// keeps them under the old name, and they are used there.

const NAME = "fap-drivers";

/** A folder under its new name and under its old one. */
export type FolderPair = { readonly now: string; readonly before: string };

export const statePair = (home: string): FolderPair => ({
  now: resolve(home, ".local", "state", NAME),
  before: resolve(home, ".local", "state", OLD_SKILL),
});

export const configPair = (home: string): FolderPair => ({
  now: resolve(home, ".config", NAME),
  before: resolve(home, ".config", OLD_SKILL),
});

const lstatOf = (path: string) => {
  try {
    return lstatSync(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
};

/** A folder itself, not a link to one. */
export const isRealFolder = (path: string): boolean => lstatOf(path)?.isDirectory() === true;

export const isLink = (path: string): boolean => lstatOf(path)?.isSymbolicLink() === true;

const inUse = ({ now, before }: FolderPair): string =>
  !existsSync(now) && isRealFolder(before) ? before : now;

/** Where this machine's threads are kept when nothing names another folder. */
export const stateFolder = (home: string): string => inUse(statePair(home));

/** This machine's config folder. */
export const configFolder = (home: string): string => inUse(configPair(home));

/** A path inside the config folder. */
export const configPath = (home: string, ...parts: readonly string[]): string =>
  join(configFolder(home), ...parts);
