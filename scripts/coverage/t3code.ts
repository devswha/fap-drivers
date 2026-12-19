import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Capabilities } from "../src/driver-kit/capabilities.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { driver as agyAcpDriver } from "../src/drivers/agy-acp.ts";
import { driver as agyDriver } from "../src/drivers/agy.ts";
import { driver as claudeDriver } from "../src/drivers/claude.ts";
import { driver as codexDriver } from "../src/drivers/codex.ts";
import { driver as omoCompatibleDriver } from "../src/drivers/omo-compatible.ts";
import { driver as omoDriver } from "../src/drivers/omo.ts";
import { driver as ompDriver } from "../src/drivers/omp.ts";
import { driver as t3codeDriver } from "../src/drivers/t3code.ts";
import { rows, slices, source, type Row, type Works } from "./t3code-rows.ts";

const scripts = resolve(import.meta.dir, "..");
const root = resolve(scripts, "..");
const output = join(root, "references", "coverage-t3code.md");

/** (harness, surface) pairs to the capabilities their driver declarations commit to. */
const declarations = new Map<string, Capabilities>();
for (const factory of [
  agyDriver,
  agyAcpDriver,
  claudeDriver,
  codexDriver,
  omoDriver,
  omoCompatibleDriver,
  ompDriver,
  t3codeDriver,
]) {
  const driver = factory(kit);
  const surfaces = driver.surfaces ?? [{ id: "default", capabilities: driver.capabilities }];
  // A driver whose one surface is its default (declared only to carry a hook, such as a fork) is
  // named by its id, as a driver without surfaces is.
  const named = surfaces.length > 1 || surfaces[0]?.id !== "default";
  for (const surface of surfaces)
    declarations.set(named ? `${driver.id}/${surface.id}` : driver.id, surface.capabilities);
}

const supports = (
  capabilities: Capabilities,
  need: "steer" | "fork" | "reasoning" | "live",
): boolean =>
  need === "steer"
    ? capabilities.steer
    : need === "fork"
      ? capabilities.fork
      : need === "live"
        ? capabilities.live_reconfigure === true
        : capabilities.reasoning.length > 0;

const CITED = /\b(?:references|scripts|src|tests)\/[A-Za-z0-9_./-]+/g;
// What a spec row may wait on: a section of a pull request, or a call by its name.
const WAITED_ON = /^(?:(?:[\w.-]+\/[\w.-]+)?#\d+ section \d+|[a-z][a-z_]*)$/;

const resolveCited = (path: string): string =>
  path.startsWith("tests/") ? resolve(scripts, path) : resolve(root, path);

type InputRow = Omit<Row, "verdict"> & Partial<Pick<Row, "verdict">>;

const checkWorks = (id: string, verdict: Works): string => {
  for (const pair of verdict.surfaces) {
    const declared = declarations.get(pair);
    if (declared === undefined) throw new Error(`${id}: ${pair} is not a declared harness surface`);
    if (verdict.needs !== undefined && !supports(declared, verdict.needs))
      throw new Error(`${id}: ${pair} does not declare ${verdict.needs}`);
  }
  for (const pair of verdict.live ?? []) {
    const declared = declarations.get(pair);
    if (declared === undefined || !supports(declared, "live"))
      throw new Error(`${id}: ${pair} does not apply changes to a live conversation`);
  }
  const { op, proof, proofMark } = verdict;
  if (!/^tests\/(?:[\w-]+\/)*[\w-]+\.test\.ts$/.test(proof))
    throw new Error(`${id}: expected a test under scripts/tests, got ${proof}`);
  if (!existsSync(resolve(scripts, proof))) throw new Error(`${id}: cannot read ${proof}`);
  const text = readFileSync(resolve(scripts, proof), "utf8");
  if (!text.includes(`.${op}(`)) throw new Error(`${id}: ${proof} does not call ${op}`);
  if (proofMark !== undefined && !text.includes(proofMark))
    throw new Error(`${id}: ${proof} does not show ${proofMark}`);
  const live = verdict.live === undefined ? "" : `; applies live on ${verdict.live.join(", ")}`;
  return `\`${op}\` on ${verdict.surfaces.join(", ")}${live}; [proof](../scripts/${proof})`;
};

const checkSpec = (id: string, waits: readonly string[], topic: string): string => {
  const odd = waits.find((each) => !WAITED_ON.test(each));
  if (waits.length === 0 || odd !== undefined)
    throw new Error(`${id}: ${odd ?? "nothing"} is neither a pull request section nor a call`);
  const named = waits.map((each) => (each.startsWith("#") ? each : `\`${each}\``));
  return `waits on ${named.join(", ")} — ${topic}`;
};

const checkPlanned = (id: string, slice: string, call: string, note?: string): string => {
  if (!slices.some((each) => each.id === slice))
    throw new Error(`${id}: slice ${slice} is not in the legend`);
  return `slice ${slice}, \`${call}\`${note === undefined ? "" : `: ${note}`}`;
};

const detailOf = (id: string, verdict: Row["verdict"]): string => {
  const detail =
    verdict.kind === "works"
      ? checkWorks(id, verdict)
      : verdict.kind === "partial"
        ? verdict.detail
        : verdict.kind === "spec"
          ? checkSpec(id, verdict.waits, verdict.topic)
          : verdict.kind === "planned"
            ? checkPlanned(id, verdict.slice, verdict.call, verdict.note)
            : verdict.reason;
  for (const match of detail.matchAll(CITED)) {
    const cited = match[0];
    if (!existsSync(resolveCited(cited)))
      throw new Error(`${id}: cited path does not exist: ${cited}`);
  }
  return detail;
};

export function render(table: readonly InputRow[] = rows): string {
  const counts = { works: 0, partial: 0, spec: 0, planned: 0, outside: 0 };
  const lines = table.map(({ id, names, meaning, verdict }) => {
    if (verdict === undefined || !Object.hasOwn(counts, verdict.kind))
      throw new Error(`${id}: unclassified`);
    counts[verdict.kind]++;
    return `| ${id} | ${names} | ${meaning} | ${verdict.kind} | ${detailOf(id, verdict)} |`;
  });
  const totals = Object.entries(counts)
    .map(([key, n]) => `${key} ${n}`)
    .join(", ");
  return [
    `t3code coverage: ${table.length} rows, ${totals}, unclassified 0`,
    "",
    `Source: \`${source.repo}\` at \`${source.revision}\`, \`${source.adapter}\` and the \`t3_*\` tools.`,
    "Spec rows name what they wait on: a section of the event-vocabulary pull request sisyphuslabs/omo-harness-skill#39, or a call the design specifies. Planned rows name their slice in the legend below and the call it adds.",
    "",
    "| ID | t3code names | Meaning | Verdict | Evidence or dependency |",
    "| --- | --- | --- | --- | --- |",
    ...lines,
    "",
    "## Legend",
    "",
    ...slices.map((slice) => `- ${slice.id}: ${slice.line}.`),
    "",
  ].join("\n");
}

export function check(): string {
  const text = render();
  if (text !== readFileSync(output, "utf8"))
    throw new Error("coverage-t3code.md differs; run with --write");
  return text;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length > 1 || (args.length && !["--write", "--check"].includes(args[0] ?? "")))
      throw new Error("usage: bun coverage/t3code.ts [--check | --write]");
    const writing = args[0] === "--write";
    const text = writing ? render() : check();
    if (writing) writeFileSync(output, text);
    console.log(text.split("\n", 1)[0]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
