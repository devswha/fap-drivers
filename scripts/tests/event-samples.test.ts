import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE } from "./support/private.ts";
import { sample, sampleFile, SAMPLES, type SampleName } from "./support/event-samples.ts";

// The mapping tables of references/fap-events.md section 12 against the event samples: each
// sample is what its recording plays to now, and each table's `sample` rows name exactly the
// kinds its sample holds.

const PAGE = join(import.meta.dir, "..", "..", "references", "fap-events.md");

const committed = (name: SampleName): string => readFileSync(sampleFile(name), "utf8");

// The kinds a harness's table names, with a message's role, and those its `sample` rows name.
const tableOf = (page: string, name: SampleName) => {
  const start = page.indexOf(`<!-- mapping: ${name} -->`);
  const rest = page.slice(start + 1);
  const end = Math.min(
    ...[rest.indexOf("<!-- mapping:"), rest.indexOf("\n## ")].filter((at) => at >= 0),
  );
  const rows = rest
    .slice(0, end)
    .split("\n")
    .filter(
      (line) => line.startsWith("| ") && !line.startsWith("| Read") && !line.startsWith("|---"),
    );
  const parsed = rows.map((line) => {
    const cells = line.split("|").map((cell) => cell.trim());
    const said = cells[2] ?? "";
    const kind = /`([a-z_]+)`/.exec(said)?.[1] ?? "";
    const role = /role `([a-z]+)`/.exec(said)?.[1];
    return { kind: role === undefined ? kind : `${kind}/${role}`, sampled: cells[3] === "sample" };
  });
  return {
    named: new Set(parsed.map((row) => row.kind)),
    sampled: new Set(parsed.filter((row) => row.sampled).map((row) => row.kind)),
  };
};

for (const name of SAMPLES)
  test(`the ${name} sample is its recording played now, and its table names what it holds`, async () => {
    const played = await sample(name);
    const text = `${played.map((line) => JSON.stringify(line)).join("\n")}\n`;
    expect(text).toBe(committed(name));
    for (const pattern of PRIVATE)
      expect({ name, leak: pattern.test(text) }).toEqual({ name, leak: false });
    const kinds = new Set(
      played.map((line) =>
        typeof line["role"] === "string"
          ? `${String(line["kind"])}/${line["role"]}`
          : String(line["kind"]),
      ),
    );
    const table = tableOf(readFileSync(PAGE, "utf8"), name);
    expect([...table.sampled].sort()).toEqual([...kinds].sort());
    expect([...kinds].filter((kind) => !table.named.has(kind))).toEqual([]);
  });
