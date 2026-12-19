import type { Capabilities } from "../../driver-kit/capabilities.ts";
import { isRecord } from "../disk/files.ts";
import { Refusal } from "../primitives/result.ts";

// Strict structured output (codex sends the thread's schema to the Responses API with
// `strict: true`) takes only the JSON Schema subset OpenAI's structured outputs guide publishes
// under "Supported schemas": the root is an object (the literal type "object") and does not use anyOf, every object is closed
// and requires every property it names, and the composition keywords the guide lists as not
// supported appear nowhere. The provider refuses anything else before the model runs. Where the
// guide is silent (oneOf, keywords beside $ref, size limits it gives no counting rule for), the
// schema is taken.

/** Keywords the guide lists as not yet supported, under "Composition". */
const UNSUPPORTED = [
  "allOf",
  "not",
  "dependentRequired",
  "dependentSchemas",
  "if",
  "then",
  "else",
] as const;

export type StrictProblem = {
  /** JSONPath of the first schema that breaks a rule, its own keys before its children. */
  readonly path: string;
  /** What that schema lacks, as the values strict output wants, and the keywords it must drop. */
  readonly needs: {
    readonly type?: "object";
    readonly additionalProperties?: false;
    readonly required?: readonly string[];
    readonly without?: readonly string[];
  };
};

// Keywords whose value is a map of names to subschemas, then those holding one subschema or a list.
// The unsupported ones are refused at their holder, so nothing below them is walked.
const MAPS = ["properties", "$defs", "definitions"] as const;
const NESTED = ["items", "prefixItems", "anyOf", "oneOf", "additionalProperties"] as const;

const step = (path: string, key: string): string =>
  /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;

const isObjectSchema = (schema: Readonly<Record<string, unknown>>): boolean => {
  const type = schema["type"];
  return (
    type === "object" ||
    (Array.isArray(type) && type.includes("object")) ||
    isRecord(schema["properties"])
  );
};

// The root must be an object, so it is held to the object rules whatever it says it is, and must
// say so with the literal type "object": no missing type, other type or type array there.
const ownProblem = (
  schema: Readonly<Record<string, unknown>>,
  path: string,
  root: boolean,
): StrictProblem | undefined => {
  const named = [...(root ? ["anyOf"] : []), ...UNSUPPORTED];
  const without = named.filter((keyword) => Object.hasOwn(schema, keyword));
  const object = isObjectSchema(schema);
  const properties = schema["properties"];
  const names = isRecord(properties) ? Object.keys(properties) : [];
  const required = schema["required"];
  const listed: readonly unknown[] = Array.isArray(required) ? required : [];
  const closed = !(object || root) || schema["additionalProperties"] === false;
  const complete = names.every((name) => listed.includes(name));
  const needs = {
    ...(!root || schema["type"] === "object" ? {} : { type: "object" as const }),
    ...(closed ? {} : { additionalProperties: false as const }),
    ...(complete ? {} : { required: names }),
    ...(without.length === 0 ? {} : { without }),
  };
  return Object.keys(needs).length === 0 ? undefined : { path, needs };
};

const children = (schema: Readonly<Record<string, unknown>>, path: string): [unknown, string][] => [
  ...MAPS.flatMap((key) => {
    const map = schema[key];
    return isRecord(map)
      ? Object.entries(map).map(([name, sub]): [unknown, string] => [
          sub,
          step(step(path, key), name),
        ])
      : [];
  }),
  ...NESTED.flatMap((key): [unknown, string][] => {
    const value = schema[key];
    if (Array.isArray(value)) return value.map((sub, at) => [sub, `${step(path, key)}[${at}]`]);
    return isRecord(value) ? [[value, step(path, key)]] : [];
  }),
];

const walk = (
  schema: Readonly<Record<string, unknown>>,
  path: string,
  root: boolean,
): StrictProblem | undefined => {
  const own = ownProblem(schema, path, root);
  if (own !== undefined) return own;
  for (const [sub, at] of children(schema, path)) {
    const found = isRecord(sub) ? walk(sub, at, false) : undefined;
    if (found !== undefined) return found;
  }
  return undefined;
};

/** The first schema the published strict rules refuse, or nothing when none of them applies. */
export const strictSchemaProblem = (schema: unknown): StrictProblem | undefined =>
  walk(isRecord(schema) ? schema : {}, "$", true);

const fixes = ({ needs }: StrictProblem): string =>
  [
    ...(needs.type === undefined ? [] : ['set type to "object"']),
    ...(needs.additionalProperties === undefined ? [] : ["set additionalProperties to false"]),
    ...(needs.required === undefined ? [] : [`list ${JSON.stringify(needs.required)} in required`]),
    ...(needs.without === undefined ? [] : [`remove ${needs.without.join(", ")}`]),
  ].join(" and ");

/**
 * Refuses a schema the harness's strict surface would reject, so it never costs a turn. The
 * schema is never rewritten: a stored one belongs to its thread, and the caller fixes theirs.
 */
export const requireStrictSchema = (
  driver: { readonly id: string; readonly capabilities: Capabilities },
  schema: unknown,
  stored = false,
): void => {
  if (driver.capabilities.strict_schema !== true || schema === undefined) return;
  const problem = strictSchemaProblem(schema);
  if (problem === undefined) return;
  const fix = `At ${problem.path}, ${fixes(problem)}, and fix every other schema the same way`;
  throw new Refusal(
    "invalid_arguments",
    `The ${driver.id} harness enforces json_schema as strict structured output, which refuses the schema at ${problem.path}: the root must be an object without anyOf, every object must set additionalProperties to false and list every property in required, and ${UNSUPPORTED.join(", ")} are not supported.`,
    {
      next_action: stored
        ? `${fix}, then create a new thread with that schema: this thread keeps the one it was created with.`
        : `${fix}.`,
      details: { reason: "schema_not_strict", path: problem.path, needs: problem.needs },
    },
  );
};
