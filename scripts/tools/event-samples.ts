import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { sample, sampleFile, SAMPLES } from "../tests/support/event-samples.ts";

// The committed event samples (tests/fixtures/events), played again from the recordings.
// `--check`, the default, names each sample that differs and exits 1; `--write` writes them.

const write = process.argv.includes("--write");
let stale = 0;
for (const name of SAMPLES) {
  const text = `${(await sample(name)).map((line) => JSON.stringify(line)).join("\n")}\n`;
  const file = sampleFile(name);
  if (write) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    continue;
  }
  let kept = "";
  try {
    kept = readFileSync(file, "utf8");
  } catch {
    kept = "";
  }
  if (kept !== text) {
    stale += 1;
    console.log(`${name}: the committed sample differs; run with --write`);
  }
}
if (!write && stale > 0) process.exitCode = 1;
