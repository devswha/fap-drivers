import { readdirSync } from "node:fs";
import { join } from "node:path";

const name = "vendor/surface";
const dir = join(import.meta.dir, "..", name);
const manifest: { files: Record<string, string> } = await Bun.file(join(dir, "SOURCE.json")).json();
const expected = new Map(Object.entries(manifest.files));
const problems: string[] = [];
for (const entry of readdirSync(dir, { withFileTypes: true })) {
  if (entry.name === "SOURCE.json") continue;
  const digest = expected.get(entry.name);
  if (digest === undefined) {
    problems.push(`extra ${entry.name}`);
    continue;
  }
  expected.delete(entry.name);
  if (
    !entry.isFile() ||
    new Bun.CryptoHasher("sha256")
      .update(await Bun.file(join(dir, entry.name)).bytes())
      .digest("hex") !== digest
  ) {
    problems.push(`changed ${entry.name}`);
  }
}
for (const file of expected.keys()) problems.push(`missing ${file}`);
if (problems.length > 0) {
  console.error(`${name} differs from SOURCE.json:\n${problems.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`${name} matches SOURCE.json`);
}
