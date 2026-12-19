import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harness } from "../sdk.ts";
import type { HarnessEvent } from "../src/driver/contract.ts";
import { extract, type Row } from "./acp-extract.ts";
import source from "./acp-source.json" with { type: "json" };
import { verdicts, type Verdict } from "./acp-verdicts.ts";

const rowsFile = join(import.meta.dir, "acp-rows.json");
const tableFile = join(import.meta.dir, "../../references/coverage-acp.md");
const events: Record<HarnessEvent["type"], true> = {
  text: true,
  thinking: true,
  tool_start: true,
  tool_end: true,
  usage: true,
  notice: true,
};
const calls = new Set(
  Object.entries(harness.here)
    .filter(([, value]) => typeof value === "function")
    .map(([key]) => key),
);
const HOSTS = ["src/driver/acp-frames.ts", "src/drivers/agy-acp.ts"];
const hostFiles = new Map<string, string>();

/** A host verdict is only real if the committed file answers that method today. */
const handles = (target: string, method: string): boolean => {
  const text = hostFiles.get(target) ?? readFileSync(join(import.meta.dir, "..", target), "utf8");
  hostFiles.set(target, text);
  return text.includes(`"${method}"`);
};

function refresh(dir: string) {
  function load(path: keyof typeof source.sha256): unknown {
    const bytes = readFileSync(join(dir, path.slice("schema/".length)));
    if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== source.sha256[path]) {
      throw new Error(`Digest mismatch for ${path} at ${source.commit}`);
    }
    return JSON.parse(bytes.toString());
  }
  const merged = new Map<string, Row>();
  for (const version of ["v1", "v2"] as const) {
    for (const suffix of [".unstable", ""] as const) {
      const rows = extract(
        load(`schema/${version}/meta${suffix}.json`),
        load(`schema/${version}/schema${suffix}.json`),
        suffix === "",
      );
      for (const row of rows) merged.set(row.id, row);
    }
  }
  const rows = [...merged.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  writeFileSync(rowsFile, `${JSON.stringify(rows, null, 2)}\n`);
}

export function render(rows: readonly Row[], decisions: ReadonlyMap<string, Verdict>): string {
  const counts = { call: 0, event: 0, host: 0, planned: 0 };
  const tables = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const { id, version, stable } of rows) {
    if (seen.has(id)) throw new Error(`Duplicate row: ${id}`);
    seen.add(id);
    const decision = decisions.get(id);
    if (!decision) throw new Error(`Missing verdict: ${id}`);
    const [kind, target] = decision.split(" ");
    const method = id.split(":").slice(2).join(":");
    const valid =
      kind === "call"
        ? calls.has(target ?? "")
        : kind === "event"
          ? Object.hasOwn(events, target ?? "")
          : kind === "planned"
            ? ["A3", "A4", "A8"].includes(target ?? "")
            : kind === "host"
              ? target !== undefined && HOSTS.includes(target) && handles(target, method)
              : false;
    if (!valid || decision !== `${kind} ${target}`)
      throw new Error(`Invalid verdict for ${id}: ${decision}`);
    if (stable && (kind === "call" || kind === "event" || kind === "host" || kind === "planned"))
      counts[kind]++;
    const table = tables.get(version) ?? [
      `## ${version}`,
      "",
      "| Row | Stability | Verdict |",
      "| --- | --- | --- |",
    ];
    table.push(`| \`${id}\` | ${stable ? "stable" : "unstable"} | ${kind} \`${target}\` |`);
    tables.set(version, table);
  }
  for (const id of decisions.keys()) if (!seen.has(id)) throw new Error(`Stale verdict: ${id}`);
  const { call, event, host, planned } = counts;
  return (
    [
      `ACP coverage: stable ${call + event + host + planned} rows, call ${call}, event ${event}, host ${host}, planned ${planned}, blank 0`,
      "Counts cover stable rows only. Verdicts describe the corresponding harness feature, not wire compatibility. `session/prompt` currently accepts text only; update variants and capability fields are classified separately.",
      "Planned rows are filled by one of three slices:",
      "- `A3`: one generic ACP wire; the host answers files, terminals and requests as events",
      "- `A4`: the new calls that fill the empty rows",
      "- `A8`: an ACP agent face, proved by a round trip",
      ...Array.from(tables.values(), (table) => table.join("\n")),
    ].join("\n\n") + "\n"
  );
}

export function check(write = false): string {
  const rows: Row[] = JSON.parse(readFileSync(rowsFile, "utf8"));
  const text = render(rows, verdicts);
  if (write) writeFileSync(tableFile, text);
  else if (text !== readFileSync(tableFile, "utf8"))
    throw new Error("Stale coverage-acp.md; run --write");
  return text.slice(0, text.indexOf("\n"));
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 2 && args[0] === "--refresh" && args[1]) refresh(args[1]);
    else if (args.length <= 1 && [undefined, "--check", "--write"].includes(args[0]))
      console.log(check(args[0] === "--write"));
    else throw new Error("Usage: acp.ts [--check | --write | --refresh <schema dir>]");
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
