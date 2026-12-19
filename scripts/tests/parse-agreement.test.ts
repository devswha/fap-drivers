import { expect, test } from "bun:test";
import { isRecord, type Json } from "../src/core/disk/files.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { op_list } from "../src/ops/index.ts";
import { parseInput } from "../src/ops/parse.ts";
import { problems, type JsonSchema, type Schema } from "../vendor/surface/index.ts";

// One schema, two readers: the SDK's parser (ops/parse.ts), which words each refusal the way its
// callers read it, and the vendored validator the generated faces run (vendor/surface `problems`).
// Neither takes an input the other refuses. A null field whose schema does not accept null is an
// absent one to the parser, so the validator is shown each input without those null fields.

const PROBES: readonly unknown[] = [
  null,
  "x",
  "",
  0,
  1,
  1.5,
  true,
  {},
  [],
  ["x"],
  [1],
  [null],
  { x: 1 },
];
const SAMPLES: Readonly<Record<string, unknown>> = {
  string: "x",
  integer: 1,
  number: 1,
  boolean: true,
  array: [],
  object: {},
};

const branchesOf = (schema: JsonSchema): JsonSchema[] => {
  const branches = schema["anyOf"] ?? schema["oneOf"];
  return [schema, ...(Array.isArray(branches) ? branches.filter(isRecord) : [])];
};

const acceptsNull = (schema: JsonSchema): boolean =>
  branchesOf(schema).some(
    (branch) =>
      branch["type"] === "null" ||
      (Array.isArray(branch["type"]) && branch["type"].includes("null")),
  );

const objectBranch = (schema: JsonSchema): JsonSchema =>
  branchesOf(schema).find(
    (branch) => isRecord(branch["properties"]) || isRecord(branch["additionalProperties"]),
  ) ?? schema;

const withoutNulls = (schema: JsonSchema, value: unknown): unknown => {
  if (Array.isArray(value)) {
    const itemSchema = isRecord(schema["items"]) ? schema["items"] : {};
    return value.map((each) => withoutNulls(itemSchema, each));
  }
  if (!isRecord(value)) return value;
  const props = propertiesOf(schema);
  const extra = isRecord(schema["additionalProperties"])
    ? schema["additionalProperties"]
    : undefined;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, field]) => {
      const fieldSchema = props[key];
      if (
        field === null &&
        (extra === undefined
          ? fieldSchema === undefined || !acceptsNull(fieldSchema)
          : fieldSchema !== undefined && !acceptsNull(fieldSchema))
      ) {
        return [];
      }
      const innerSchema = fieldSchema ?? extra;
      if (innerSchema === undefined) return [[key, field]];
      return [[key, withoutNulls(objectBranch(innerSchema), field)]];
    }),
  );
};

// A value the field takes: its first listed value, else one of its first type.
const sample = (schema: JsonSchema): unknown => {
  for (const branch of branchesOf(schema)) {
    const values = branch["enum"];
    if (Array.isArray(values)) return values[0];
    if (typeof branch["type"] === "string") return SAMPLES[branch["type"]];
  }
  return "x";
};

const propertiesOf = (schema: JsonSchema): Readonly<Record<string, JsonSchema>> =>
  isRecord(schema["properties"])
    ? Object.fromEntries(
        Object.entries(schema["properties"]).flatMap(([key, field]) =>
          isRecord(field) ? [[key, field]] : [],
        ),
      )
    : {};

// The input with only its required fields, each field given every probe, and every field that
// can be an object given one whose own fields take every probe.
const inputsFor = (schema: JsonSchema): Json[] => {
  const declared = propertiesOf(schema);
  const required = Array.isArray(schema["required"]) ? schema["required"] : [];
  const base = Object.fromEntries(
    Object.entries(declared).flatMap(([key, field]) =>
      required.includes(key) ? [[key, sample(field)]] : [],
    ),
  );
  return [
    base,
    { ...base, surprise: 1 },
    ...Object.entries(declared).flatMap(([key, field]) => [
      ...PROBES.map((probe) => ({ ...base, [key]: probe })),
      ...branchesOf(field).flatMap((branch) => {
        const inner = propertiesOf(branch);
        const filled = Object.fromEntries(
          Object.entries(inner).map(([name, each]) => [name, sample(each)]),
        );
        if (Object.keys(inner).length === 0) return [];
        return [
          { ...base, [key]: filled },
          ...Object.keys(inner).flatMap((name) =>
            PROBES.map((probe) => ({ ...base, [key]: { ...filled, [name]: probe } })),
          ),
        ];
      }),
    ]),
  ];
};

const takes = (input: Schema<object>, json: Json): boolean => {
  try {
    parseInput(input, json);
    return true;
  } catch (error) {
    if (error instanceof Refusal) return false;
    throw error;
  }
};

test.each(op_list().map((op) => [op.name, op.input] as const))(
  "%s: the parser takes an input exactly when the vendored validator finds nothing wrong in it",
  (_, input) => {
    const disagreements = inputsFor(input.json).flatMap((json) => {
      const found = problems(input.json, withoutNulls(input.json, json));
      return takes(input, json) === (found.length === 0) ? [] : [{ json, found }];
    });

    expect(disagreements).toEqual([]);
  },
);
