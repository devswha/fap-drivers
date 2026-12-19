import { readFileSync } from "node:fs";
import { join } from "node:path";
import { op_list } from "../sdk.ts";

// Fails when an op, or a field of an op's input at any depth, has a name that references/names.md
// does not give for fap-drivers: the FAP / fap-drivers column of its table and its list of names
// in use. A name only another system's column gives (dori-link's `client_id`, the local SDK's
// `outcome`) is caught where it is introduced, since it means something else there.

export const NAMES = join(import.meta.dir, "..", "..", "references", "names.md");

const ticked = (text: string): string[] =>
  [...text.matchAll(/`([^`\s]+)`/g)].map((match) => match[1] ?? "");

const IN_USE = "## Names in use";
// The table's columns: concept, FAP / fap-drivers, dori-link / dori.bot, local Dori SDK.
const OURS = 2;

export const knownNames = (text: string): Set<string> => {
  const [table = "", inUse = ""] = text.split(IN_USE);
  const ours = table
    .split("\n")
    .filter((line) => line.startsWith("|"))
    .flatMap((line) => ticked(line.split("|")[OURS] ?? ""));
  return new Set([...ours, ...ticked(inUse)]);
};

type Schema = Readonly<Record<string, unknown>>;
const isSchema = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Every field name of `schema`, nested objects and array items included, as `a.b.c`. */
export const fieldPaths = (schema: Schema, prefix = ""): string[] => {
  const properties = isSchema(schema["properties"]) ? schema["properties"] : {};
  const items = isSchema(schema["items"]) ? fieldPaths(schema["items"], prefix) : [];
  const branches = ["anyOf", "oneOf"].flatMap((key) => {
    const list = schema[key];
    return Array.isArray(list)
      ? list.filter(isSchema).flatMap((each) => fieldPaths(each, prefix))
      : [];
  });
  return [
    ...Object.entries(properties).flatMap(([name, inner]) => [
      `${prefix}${name}`,
      ...(isSchema(inner) ? fieldPaths(inner, `${prefix}${name}.`) : []),
    ]),
    ...items,
    ...branches,
  ];
};

type Listed = { readonly name: string; readonly input: Schema };

export const unknownNames = (known: ReadonlySet<string>, ops: readonly Listed[]): string[] =>
  ops.flatMap(({ name, input }) => [
    ...(known.has(name) ? [] : [`op ${name}`]),
    ...[...new Set(fieldPaths(input))]
      .filter((path) => !known.has(path.split(".").at(-1) ?? path))
      .map((path) => `field ${name}.${path}`),
  ]);

if (import.meta.main) {
  const unknown = unknownNames(knownNames(readFileSync(NAMES, "utf8")), op_list());
  if (unknown.length > 0) {
    console.error(`names not in references/names.md:\n${unknown.join("\n")}`);
    process.exitCode = 1;
  } else {
    console.log("every op and field name is in references/names.md");
  }
}
