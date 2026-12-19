import { chmodSync, readdirSync } from "node:fs";
import { join } from "node:path";

// A pointer's record is unwritable when the pointers' folder and each pointer's own record folder
// are (device/pointers.ts); its lock and its key's claim (locks/, keys/) stay writable.
const KEPT = new Set(["locks", "keys"]);

/** The same seal as a shell line, for a fake device program to run before it answers. */
export const sealPointersLine = (remotes: string): string =>
  `for d in "${remotes}"/*/; do case "$d" in */locks/|*/keys/) ;; *) chmod 0555 "$d" ;; esac; done; chmod 0555 "${remotes}"`;

const recordDirs = (remotes: string): string[] =>
  readdirSync(remotes, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !KEPT.has(entry.name))
    .map((entry) => join(remotes, entry.name));

export const sealPointers = (remotes: string): void => {
  for (const dir of recordDirs(remotes)) chmodSync(dir, 0o555);
  chmodSync(remotes, 0o555);
};

export const unsealPointers = (remotes: string): void => {
  chmodSync(remotes, 0o755);
  for (const dir of recordDirs(remotes)) chmodSync(dir, 0o755);
};
