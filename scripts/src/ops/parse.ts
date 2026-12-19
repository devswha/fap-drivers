import type { JsonSchema, Schema } from "../../vendor/surface/index.ts";
import { isRecord, type Json } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import { REFUSALS } from "./fields.ts";

/** What `parseInput` hands back for an input of type `I`: a field left out (or given null when its schema does not accept null) is no key. */
export type Parsed<I> = { [K in keyof I]: Exclude<I[K], undefined> };

type Problem = { readonly key: string; readonly phrase: string };
type Decoded = { readonly value: unknown } | Problem;

const isProblem = (decoded: Decoded): decoded is Problem => "phrase" in decoded;
const schemaOf = (value: unknown): JsonSchema => (isRecord(value) ? value : {});
const listOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const branchesOf = (schema: JsonSchema) => listOf(schema["anyOf"] ?? schema["oneOf"]).map(schemaOf);

const acceptsNull = (schema: JsonSchema): boolean =>
  schema["type"] === "null" ||
  (Array.isArray(schema["type"]) && schema["type"].includes("null")) ||
  branchesOf(schema).some((branch) => acceptsNull(branch));

const typeOf = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
const fits = (type: unknown, value: unknown): boolean =>
  type === undefined || type === typeOf(value) || (type === "integer" && Number.isInteger(value));

const NOUNS: Readonly<Record<string, string>> = {
  string: "a string",
  boolean: "true or false",
  number: "a number",
  integer: "an integer",
  object: "an object",
  null: "null",
};

// The bounds a number takes, as a refusal says them: " from 1 to 600000", " of at least 0".
const range = (schema: JsonSchema): string => {
  const { minimum, maximum } = schema;
  const low = typeof minimum === "number" ? minimum : undefined;
  const high = typeof maximum === "number" ? maximum : undefined;
  if (low !== undefined && high !== undefined) return ` from ${low} to ${high}`;
  if (low !== undefined) return ` of at least ${low}`;
  return high === undefined ? "" : ` of at most ${high}`;
};

const outside = (schema: JsonSchema, value: unknown): boolean =>
  typeof value === "number" &&
  ((typeof schema["minimum"] === "number" && value < schema["minimum"]) ||
    (typeof schema["maximum"] === "number" && value > schema["maximum"]));

// What a value of the schema's type is called: what a value of another type is told it must be.
const noun = (schema: JsonSchema): string => {
  if (schema["type"] !== "array")
    return `${NOUNS[String(schema["type"])] ?? "a value"}${range(schema)}`;
  return schemaOf(schema["items"])["type"] === "string" ? "a list of strings" : "a list";
};

// What a field takes, for a value of its type it does not take or a required field left out: its
// values, or every shape it takes ('"all", "none" or an object').
const allowed = (key: string, schema: JsonSchema): string => {
  const values = schema["enum"];
  const shapes = branchesOf(schema).map((branch) => {
    const named = branch["enum"];
    return Array.isArray(named)
      ? named.map((each) => JSON.stringify(each)).join(", ")
      : noun(branch);
  });
  const said = shapes.reduce(
    (text, shape, at) =>
      at === 0 ? shape : `${text}${at < shapes.length - 1 ? ", " : " or "}${shape}`,
    "",
  );
  return (
    REFUSALS[key] ?? (Array.isArray(values) ? `one of ${values.join(", ")}` : said || noun(schema))
  );
};

// A list is refused whole: an item of another type makes it not a list of that type, and an item
// of the type the list does not take is told what the list takes.
const items = (schema: JsonSchema, value: readonly unknown[], key: string): Decoded => {
  const item = schemaOf(schema["items"]);
  if (!value.every((each) => fits(item["type"], each))) return { key, phrase: noun(schema) };
  const decoded = value.map((each) => decode(item, each, key));
  return (
    decoded.find(isProblem) ?? {
      value: decoded.map((each) => ("value" in each ? each.value : each)),
    }
  );
};

const fields = (schema: JsonSchema, value: Json): Decoded => {
  const required = listOf(schema["required"]);
  const parsed: Record<string, unknown> = {};
  for (const [name, declared] of Object.entries(schemaOf(schema["properties"]))) {
    const field = schemaOf(declared);
    const given = value[name];
    if (given === undefined || (given === null && !acceptsNull(field))) {
      if ("default" in field) parsed[name] = structuredClone(field["default"]);
      else if (required.includes(name)) return { key: name, phrase: allowed(name, field) };
      continue;
    }
    const decoded = decode(field, given, name);
    if (isProblem(decoded)) return decoded;
    parsed[name] = decoded.value;
  }
  return { value: parsed };
};

const decode = (schema: JsonSchema, value: unknown, key: string): Decoded => {
  const branches = branchesOf(schema);
  if (branches.length > 0) {
    // The branch of the value's type says what is wrong inside it; a value no branch takes, or one
    // its branch refuses as a whole, is told every shape the field takes.
    const branch = branches.find((each) => fits(each["type"], value));
    const decoded = branch === undefined ? undefined : decode(branch, value, key);
    if (decoded !== undefined && !(isProblem(decoded) && decoded.key === key)) return decoded;
    return { key, phrase: allowed(key, schema) };
  }
  if (!fits(schema["type"], value) || outside(schema, value)) return { key, phrase: noun(schema) };
  const values = schema["enum"];
  if (Array.isArray(values) && !values.includes(value))
    return { key, phrase: allowed(key, schema) };
  if (Array.isArray(value)) return items(schema, value, key);
  if (isRecord(value) && isRecord(schema["properties"])) return fields(schema, value);
  // A record's values are each of the one schema it names (s.record).
  const each = schema["additionalProperties"];
  if (isRecord(value) && isRecord(each)) {
    for (const [name, inner] of Object.entries(value)) {
      const decoded = decode(each, inner, `${key}.${name}`);
      if (isProblem(decoded)) return decoded;
    }
  }
  return { value };
};

/** The names an input declares, in declared order: what its unknown-name refusal accepts. */
export const accepted = (input: Schema<object>): string[] =>
  Object.keys(schemaOf(input.json["properties"]));

// What decode built from an input's own schema is of the input's type.
const parsedBy = <I>(_input: Schema<I>, decoded: Decoded): decoded is { value: Parsed<I> } =>
  !isProblem(decoded) && isRecord(decoded.value);

/**
 * A call's parameters, read against its input schema (fields.ts): a name a closed input does not
 * declare is refused before anything else, then every field is read in declared order and the first
 * wrong one is refused. Every refusal is `invalid_arguments`.
 *
 * The schema is read here, not through the vendored validator (`problems`, vendor/surface): that
 * one lists every wrong field at once, each as a path and a phrase of its own, knows no default and
 * takes null as a value everywhere, while a refusal here treats null as absent unless the field's schema accepts null and names the first wrong field in declared order in the
 * words its callers already read (tests/params-golden.test.ts). tests/parse-agreement.test.ts holds
 * the two to one verdict: an input is taken here exactly when `problems` finds nothing in it.
 */
export const parseInput = <I extends object>(input: Schema<I>, json: Json): Parsed<I> => {
  const names = accepted(input);
  const unknown =
    input.json["additionalProperties"] === false
      ? Object.keys(json).filter((key) => !names.includes(key))
      : [];
  if (unknown.length > 0) {
    throw new Refusal("invalid_arguments", `Unknown parameter: ${unknown.join(", ")}.`, {
      details: { unknown, accepted: names },
    });
  }
  const decoded = decode(input.json, json, "input");
  if (parsedBy(input, decoded)) return decoded.value;
  const { key, phrase } = isProblem(decoded) ? decoded : { key: "input", phrase: "an object" };
  throw new Refusal("invalid_arguments", `${key} must be ${phrase}.`);
};
