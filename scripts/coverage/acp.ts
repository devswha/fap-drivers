import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harness } from "../sdk.ts";
import { ACP_CLAUSES } from "../src/conformance/acp.ts";
import { ROUNDTRIP_CLAUSES } from "../src/conformance/roundtrip.ts";
import { VOCABULARY_KINDS } from "../src/core/events/vocabulary.ts";
import { ACP_CAPABILITIES, type CapabilityMap } from "../src/wire/acp/capabilities.ts";
import { extract, type Row } from "./acp-extract.ts";
import { clauses, proofs } from "./acp-proofs.ts";
import source from "./acp-source.json" with { type: "json" };
import { verdicts, type Verdict } from "./acp-verdicts.ts";

const rowsFile = join(import.meta.dir, "acp-rows.json");
const tableFile = join(import.meta.dir, "../../references/coverage-acp.md");
/** An `event` verdict names a kind of the entity vocabulary (core/events/vocabulary.ts). */
export const EVENT_TARGETS: ReadonlySet<string> = new Set(VOCABULARY_KINDS);
const calls = new Set(
  Object.entries(harness.here)
    .filter(([, value]) => typeof value === "function")
    .map(([key]) => key),
);
/** The generic wire's files: what a `host` verdict names. */
const WIRE = "src/wire/acp/";
const WIRE_FILES = readdirSync(join(import.meta.dir, "..", WIRE))
  .filter((name) => name.endsWith(".ts"))
  .map((name) => `${WIRE}${name}`);
const SLICES = ["A3", "A4", "A8"];
/** Deferred slices hold unstable rows only (plan Appendix B). */
const DEFERRED = ["U1", "U2", "U3", "U4", "U5"];

/** What a `capability` and a `face` verdict are checked against. */
export type Known = {
  readonly capabilities: CapabilityMap;
  /** The round-trip clauses the kit exports, by full id such as `R01-CAPS`. */
  readonly faces: ReadonlySet<string>;
  /** Every clause the conformance and round-trip kits export: what `--strict` lets a proof name. */
  readonly exported: ReadonlySet<string>;
};
const KNOWN: Known = {
  capabilities: ACP_CAPABILITIES,
  faces: new Set(ROUNDTRIP_CLAUSES),
  exported: new Set([...ACP_CLAUSES, ...ROUNDTRIP_CLAUSES]),
};

/** The FAP capability the wire maps a capability row's field to, or undefined. */
const mapped = (capabilities: CapabilityMap, id: string): string | undefined => {
  const [version, kind, ...path] = id.split(":");
  if (version !== "v1" && version !== "v2") return undefined;
  const side =
    kind === "AgentCapabilities" ? "agent" : kind === "ClientCapabilities" ? "client" : undefined;
  if (side === undefined) return undefined;
  const table: Readonly<Record<string, string>> = capabilities[version][side];
  const field = path.join(":");
  return Object.hasOwn(table, field) ? table[field] : undefined;
};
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

export function render(
  rows: readonly Row[],
  decisions: ReadonlyMap<string, Verdict>,
  proved: ReadonlyMap<string, readonly string[]>,
  known: Known = KNOWN,
  // --strict (plan section 6, P11): no stable row is planned, every clause a stable row names is
  // one a kit exports, and a capability row names a clause that uses its field besides the read.
  strict = false,
): string {
  const counts = { call: 0, event: 0, host: 0, capability: 0, face: 0, planned: 0 };
  const counted = (kind: string | undefined): kind is keyof typeof counts =>
    kind !== undefined && Object.hasOwn(counts, kind);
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
          ? EVENT_TARGETS.has(target ?? "")
          : kind === "planned"
            ? SLICES.includes(target ?? "") || (!stable && DEFERRED.includes(target ?? ""))
            : kind === "host"
              ? target !== undefined && WIRE_FILES.includes(target) && handles(target, method)
              : kind === "capability"
                ? target !== undefined && mapped(known.capabilities, id) === target
                : kind === "face"
                  ? [...known.faces].some((clause) => clause.startsWith(`${target}-`))
                  : false;
    if (!valid || decision !== `${kind} ${target}`)
      throw new Error(`Invalid verdict for ${id}: ${decision}`);
    const proof = proved.get(id) ?? [];
    if (kind === "planned" && DEFERRED.includes(target ?? "")) {
      if (proof.length > 0) throw new Error(`Deferred row names a proof: ${id}`);
    } else if (proof.length === 0) throw new Error(`Missing proof: ${id}`);
    for (const [index, clause] of proof.entries()) {
      if (!clauses.has(clause)) throw new Error(`Unknown clause for ${id}: ${clause}`);
      if (proof.indexOf(clause) !== index) throw new Error(`Repeated clause for ${id}: ${clause}`);
    }
    if (kind === "face" && !proof.includes(target ?? ""))
      throw new Error(`Face clause not among the proofs of ${id}: ${target}`);
    if (strict && stable) {
      if (kind === "planned") throw new Error(`Planned stable row: ${id}`);
      const unexported = proof.find((clause) => !known.exported.has(clauses.get(clause) ?? ""));
      if (unexported !== undefined) throw new Error(`Unexported clause for ${id}: ${unexported}`);
      // A capability row's read clause shows only that the field was read at initialize; the row
      // is done once a clause exercises what the field gates.
      const read = id.includes(":AgentCapabilities:") ? "A03" : "A02";
      if (kind === "capability" && proof.every((clause) => clause === read))
        throw new Error(`Capability row proved by its read alone: ${id}`);
    }
    if (stable && counted(kind)) counts[kind]++;
    const table = tables.get(version) ?? [
      `## ${version}`,
      "",
      "| Row | Stability | Verdict | Proof |",
      "| --- | --- | --- | --- |",
    ];
    table.push(
      `| \`${id}\` | ${stable ? "stable" : "unstable"} | ${kind} \`${target}\` | ${proof.join(", ") || "-"} |`,
    );
    tables.set(version, table);
  }
  for (const id of decisions.keys()) if (!seen.has(id)) throw new Error(`Stale verdict: ${id}`);
  for (const id of proved.keys()) if (!seen.has(id)) throw new Error(`Stale proof: ${id}`);
  const { call, event, host, capability, face, planned } = counts;
  return (
    [
      `ACP coverage: stable ${call + event + host + capability + face + planned} rows, call ${call}, event ${event}, host ${host}, capability ${capability}, face ${face}, planned ${planned}, blank 0`,
      "Counts cover stable rows only. Verdicts describe the corresponding harness feature, not wire compatibility. `session/prompt` takes content blocks through `thread_send`, and a block other than text or a resource link reaches only a surface that lists its type; update variants and capability fields are classified separately.",
      "A `capability` verdict names the FAP capability the ACP wire maps that field to (`served` or `display` for a field the host declares), as `src/wire/acp/capabilities.ts` lists it. A `face` verdict names a clause of the round-trip kit, `src/conformance/roundtrip.ts`. Proof names the conformance clauses that prove the row: `A01` to `A19` on the wire, `R01` to `R08` through the round trip. A clause arrives with the slice that builds its row, so a named clause may not run yet; `--strict` (P11) refuses a planned stable row, a proof that no kit exports, and a capability row proved by its read clause alone (`A03` for the agent's fields, `A02` for the client's), not by a clause that uses the field.",
      "No row is planned in a slice now. A row a schema refresh adds may be, and only an unstable one (`--strict`), in one of three slices:",
      "- `A3`: one generic ACP wire; the host answers files, terminals and requests as events",
      "- `A4`: the new calls that fill the empty rows",
      "- `A8`: an ACP agent face, proved by a round trip",
      "Unstable rows may instead be deferred, and then name no proof:",
      "- `U1`: MCP over ACP, a draft RFD for one MCP revision; a stdio MCP server already reaches every agent",
      "- `U2`: `providers/*`, which carry model endpoints and header secrets and wait on sealed hand-over of secrets across a link",
      "- `U3`: `session/archive` and `session/unarchive`; FAP has one archived state and `thread_close` owns it",
      "- `U4`: `proxy/*`; proxy chains are an RFD, and the face is an agent, not a conductor",
      "- `U5`: v1's `session/status`; it says whether the agent holds a session, not whether a turn ended, so only v2 recovers a cut turn through it",
      ...Array.from(tables.values(), (table) => table.join("\n")),
    ].join("\n\n") + "\n"
  );
}

export function check(write = false, strict = false): string {
  const rows: Row[] = JSON.parse(readFileSync(rowsFile, "utf8"));
  const text = render(rows, verdicts, proofs, KNOWN, strict);
  if (write) writeFileSync(tableFile, text);
  else if (text !== readFileSync(tableFile, "utf8"))
    throw new Error("Stale coverage-acp.md; run --write");
  return text.slice(0, text.indexOf("\n"));
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const strict = args.includes("--strict");
    const rest = args.filter((arg) => arg !== "--strict");
    if (rest.length === 2 && rest[0] === "--refresh" && rest[1] && !strict) refresh(rest[1]);
    else if (rest.length <= 1 && [undefined, "--check", "--write"].includes(rest[0]))
      console.log(check(rest[0] === "--write", strict));
    else
      throw new Error(
        "Usage: acp.ts [--check | --write] [--strict] | acp.ts --refresh <schema dir>",
      );
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
