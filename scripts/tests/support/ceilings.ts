import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const setCeilings = (home: string, body: string): void => {
  const dir = join(home, ".config", "omo-harness");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "access.json"), body);
};
