import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { op_list } from "../sdk.ts";
import { asText, isRecord, type Json } from "../src/core/disk/files.ts";

// The call table of references/sdk.md, rendered from the op registry (`op_list()`): a row for
// each call, then a row for each of its parameters with what it takes and the description its
// schema gives (src/ops/fields.ts). Only the lines between the two marker comments are read or
// written. `--check`, the default, prints the lines that differ and exits 1 when the committed
// table is not the rendered one; `--write` puts the rendered table in place.

const REFERENCE = join(import.meta.dir, "..", "..", "references", "sdk.md");
const BEGIN =
  "<!-- calls: rendered from op_list() by scripts/tools/render-reference.ts; change src/ops, then run it with --write -->";
const END = "<!-- calls: end -->";

type Listed = ReturnType<typeof op_list>[number];

// Text in a cell as markdown reads it: a pipe would end the cell, an angle bracket open a tag.
const cell = (text: string): string =>
  text.replaceAll("|", "\\|").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const valuesOf = (values: readonly unknown[]): string =>
  values.map((value) => `\`${String(value)}\``).join(", ");

const takes = (schema: Json): string => {
  const values = schema["enum"];
  if (Array.isArray(values)) return valuesOf(values);
  const branches = schema["anyOf"] ?? schema["oneOf"];
  if (Array.isArray(branches)) return branches.filter(isRecord).map(takes).join(" or ");
  const type = schema["type"];
  if (type !== "array") return typeof type === "string" ? type : "any JSON";
  const items = isRecord(schema["items"]) ? schema["items"] : {};
  const listed = items["enum"];
  if (Array.isArray(listed)) return `list of ${valuesOf(listed)}`;
  return typeof items["type"] === "string" ? `list of ${items["type"]}s` : "list";
};

const rowsOf = (op: Listed): string[] => {
  const lead = `| \`${op.name}\`${op.internal ? " (internal)" : ""} | ${op.access} | ${op.retry} |`;
  const { input } = op;
  const properties = isRecord(input["properties"]) ? input["properties"] : undefined;
  const required = Array.isArray(input["required"]) ? input["required"] : [];
  const fields = Object.entries(properties ?? {}).flatMap(([name, field]) => {
    if (!isRecord(field)) return [];
    const said = `${takes(field)}${required.includes(name) ? "; required" : ""}`;
    return [`${lead} \`${name}\` | ${cell(said)} | ${cell(asText(field["description"]) ?? "")} |`];
  });
  // An input that declares no field is handed to the call whole; one that declares some and is
  // not closed drops every other name.
  const open =
    input["additionalProperties"] === false
      ? []
      : properties === undefined
        ? [`${lead} any field | any JSON | ${cell(asText(input["description"]) ?? "")} |`]
        : [`${lead} any other field | | Dropped before the call runs. |`];
  return [`${lead} | | ${cell(op.description)} |`, ...fields, ...open];
};

const render = (): string[] => [
  "| Call | Access | Retry | Parameter | Takes | Description |",
  "| --- | --- | --- | --- | --- | --- |",
  ...op_list().flatMap(rowsOf),
];

const sections = (text: string) => {
  const lines = text.split("\n");
  const begin = lines.indexOf(BEGIN);
  const end = lines.indexOf(END);
  if (begin === -1 || end < begin)
    throw new Error(`${REFERENCE} has no call table between ${BEGIN} and ${END}`);
  return {
    before: lines.slice(0, begin + 1),
    table: lines.slice(begin + 1, end),
    after: lines.slice(end),
  };
};

/**
 * The lines by which the committed table differs from the rendered one: `- ` for a line only the
 * file has, `+ ` for one only the render has. Empty when the two are the same.
 */
export const differences = (text: string = readFileSync(REFERENCE, "utf8")): string[] => {
  const committed = sections(text).table;
  const rendered = render();
  if (committed.join("\n") === rendered.join("\n")) return [];
  const kept = new Set(committed);
  const made = new Set(rendered);
  const lines = [
    ...committed.filter((line) => !made.has(line)).map((line) => `- ${line}`),
    ...rendered.filter((line) => !kept.has(line)).map((line) => `+ ${line}`),
  ];
  return lines.length > 0 ? lines : ["the same rows, in another order"];
};

const written = (text: string = readFileSync(REFERENCE, "utf8")): string => {
  const { before, after } = sections(text);
  return [...before, ...render(), ...after].join("\n");
};

if (import.meta.main) {
  const [mode = "--check", ...rest] = process.argv.slice(2);
  try {
    if (rest.length > 0 || (mode !== "--check" && mode !== "--write")) {
      console.error("usage: bun tools/render-reference.ts [--check | --write]");
      process.exitCode = 2;
    } else if (mode === "--write") {
      writeFileSync(REFERENCE, written());
      console.log(`${REFERENCE}: the call table is written from op_list()`);
    } else {
      const lines = differences();
      if (lines.length === 0) console.log(`${REFERENCE}: the call table matches op_list()`);
      else {
        console.error(
          `${REFERENCE}: the call table differs from op_list(); run bun tools/render-reference.ts --write\n${lines.join("\n")}`,
        );
        process.exitCode = 1;
      }
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
