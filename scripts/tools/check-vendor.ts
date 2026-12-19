import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

// Fails when a file of a vendored folder differs from the sha256 its SOURCE.json recorded when it
// was copied, or is missing or extra. Only `files` is checked. vendor/surface was copied with
// `bun <skill-creator>/surface/vendor.ts vendor/surface`; vendor/acp holds the pinned ACP schema
// (coverage/acp-source.json). SOURCE.json's `revision` is informational: the commit the copy was
// taken from. This check runs without the source, so it cannot tell whether that commit holds
// these files, and does not read it.

const FOLDERS = ["vendor/surface", "vendor/acp"];

const filesIn = (dir: string, prefix = ""): string[] =>
  readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    const named = prefix === "" ? entry : `${prefix}/${entry}`;
    return statSync(path).isDirectory() ? filesIn(path, named) : [named];
  });

const problems: string[] = [];
for (const name of FOLDERS) {
  const dir = join(import.meta.dir, "..", name);
  const manifest: { files: Record<string, string> } = await Bun.file(
    join(dir, "SOURCE.json"),
  ).json();
  const expected = new Map(Object.entries(manifest.files));
  for (const file of filesIn(dir)) {
    if (file === "SOURCE.json") continue;
    const digest = expected.get(file);
    if (digest === undefined) {
      problems.push(`${name}: extra ${file}`);
      continue;
    }
    expected.delete(file);
    const actual = new Bun.CryptoHasher("sha256")
      .update(await Bun.file(join(dir, file)).bytes())
      .digest("hex");
    if (actual !== digest) problems.push(`${name}: changed ${file}`);
  }
  for (const file of expected.keys()) problems.push(`${name}: missing ${file}`);
}
if (problems.length > 0) {
  console.error(`a vendored folder differs from its SOURCE.json:\n${problems.join("\n")}`);
  process.exitCode = 1;
} else {
  console.log(`${FOLDERS.join(", ")} match their SOURCE.json`);
}
