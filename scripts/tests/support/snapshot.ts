import { readdirSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
export const snapshot = (dir: string) =>
  ["", ...readdirSync(dir, { recursive: true }).map(String).sort()].map((name) => {
    const s = statSync(join(dir, name), { bigint: true });
    return `${name}:${s.mtimeNs}:${s.size}`;
  });

export const beforeRelease = (dir: string) => {
  for (const name of ["", ...readdirSync(dir, { recursive: true }).map(String)]) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) utimesSync(path, 1, 1);
  }
  return snapshot(dir);
};
