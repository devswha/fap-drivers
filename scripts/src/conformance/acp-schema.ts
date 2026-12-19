import { join } from "node:path";
import { isRecord, type Json } from "../core/disk/files.ts";
import source from "../../coverage/acp-source.json" with { type: "json" };

// The pinned ACP schema (coverage/acp-source.json), vendored under vendor/acp and checked against
// its digest, and an instance of any of its definitions: every property filled, the first branch
// of a union taken, so a fold that reads a field sees it.

type Path = keyof typeof source.sha256;

export const loadSchema = async (path: Path): Promise<Json> => {
  const file = join(import.meta.dir, "..", "..", "vendor", "acp", path.slice("schema/".length));
  const bytes = await Bun.file(file).bytes();
  const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
  if (digest !== source.sha256[path]) throw new Error(`${file} is not the pinned ${path}`);
  const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!isRecord(parsed)) throw new Error(`${file} is not a schema`);
  return parsed;
};

export const definitions = (schema: Json): Json => {
  const defs = schema["$defs"];
  return isRecord(defs) ? defs : {};
};

const DEPTH = 12;

/** An instance of `node`, resolving `$ref` in `defs`; strings are `<name>-value`. */
export const instanceOf = (defs: Json, node: unknown, name = "x", depth = 0): unknown => {
  if (!isRecord(node) || depth > DEPTH) return null;
  const ref = node["$ref"];
  if (typeof ref === "string")
    return instanceOf(defs, defs[ref.split("/").at(-1) ?? ""], name, depth + 1);
  if ("const" in node) return node["const"];
  const choices = node["enum"];
  if (Array.isArray(choices)) return choices[0];
  for (const key of ["oneOf", "anyOf"] as const) {
    const branches = node[key];
    if (Array.isArray(branches)) {
      const first = branches.find((branch) => isRecord(branch) && branch["type"] !== "null");
      return instanceOf(defs, { ...node, [key]: undefined, ...first }, name, depth + 1);
    }
  }
  const all = node["allOf"];
  if (Array.isArray(all)) {
    const parts = all.map((part) => instanceOf(defs, part, name, depth + 1));
    const merged = parts.filter(isRecord);
    const own = instanceOf(defs, { ...node, allOf: undefined }, name, depth + 1);
    // A part that is a string or a number (an id, an enum) is the instance, not a field of one.
    const scalar = parts.find((part) => part !== null && !isRecord(part));
    if (merged.length === 0 && !isRecord(own) && scalar !== undefined) return scalar;
    return Object.assign({}, ...merged, isRecord(own) ? own : {});
  }
  const type = Array.isArray(node["type"]) ? node["type"].find((t) => t !== "null") : node["type"];
  switch (type) {
    case "object": {
      const properties = isRecord(node["properties"]) ? node["properties"] : {};
      return Object.fromEntries(
        Object.entries(properties).map(([key, value]) => [
          key,
          key === "_meta" ? { "example.com/key": name } : instanceOf(defs, value, key, depth + 1),
        ]),
      );
    }
    case "array":
      return [instanceOf(defs, node["items"], name, depth + 1)];
    case "string":
      return `${name}-value`;
    case "integer":
    case "number":
      return 7;
    case "boolean":
      return true;
    default:
      return isRecord(node["properties"])
        ? instanceOf(defs, { ...node, type: "object" }, name, depth)
        : null;
  }
};

/** Each variant of a tagged union definition, by the value of its `tag` property. */
export const variants = (defs: Json, union: string, tag: string): Map<string, unknown> => {
  const node = defs[union];
  // v1 writes its unions as `oneOf`, v2 as `anyOf`.
  const members = isRecord(node) ? (node["oneOf"] ?? node["anyOf"]) : undefined;
  const branches = Array.isArray(members) ? members : [];
  const found = new Map<string, unknown>();
  for (const branch of branches) {
    if (!isRecord(branch) || !isRecord(branch["properties"])) continue;
    const tagged = branch["properties"][tag];
    if (isRecord(tagged) && typeof tagged["const"] === "string") found.set(tagged["const"], branch);
  }
  return found;
};
