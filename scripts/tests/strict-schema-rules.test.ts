import { expect, test } from "bun:test";
import { strictSchemaProblem, type StrictProblem } from "../src/core/content/strict-schema.ts";

// A closed object requiring all its properties, as strict structured output wants every object.
const closed = (properties: Readonly<Record<string, unknown>>, extra: object = {}) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
  ...extra,
});

const BRANCH = closed({ id: { type: "string" } });

const cases: readonly (readonly [string, unknown, StrictProblem | undefined])[] = [
  [
    "$defs reached through $ref, and a root recursion",
    closed(
      { a: { $ref: "#/$defs/A" }, more: { type: "array", items: { $ref: "#" } } },
      { $defs: { A: BRANCH } },
    ),
    undefined,
  ],
  [
    "an open object under $defs",
    closed({ a: { $ref: "#/$defs/A" } }, { $defs: { A: { type: "object", properties: {} } } }),
    { path: "$.$defs.A", needs: { additionalProperties: false } },
  ],
  [
    'a closed ["object", "null"] type array',
    closed({ o: { ...BRANCH, type: ["object", "null"] } }),
    undefined,
  ],
  [
    'an open ["object", "null"] type array',
    closed({ o: { type: ["object", "null"], properties: { x: { type: "string" } } } }),
    { path: "$.properties.o", needs: { additionalProperties: false, required: ["x"] } },
  ],
  [
    "anyOf below the root with closed object branches",
    closed({ v: { anyOf: [BRANCH, { type: "null" }] } }),
    undefined,
  ],
  [
    "anyOf below the root with an open object branch",
    closed({ v: { anyOf: [BRANCH, { type: "object", properties: { n: { type: "number" } } }] } }),
    {
      path: "$.properties.v.anyOf[1]",
      needs: { additionalProperties: false, required: ["n"] },
    },
  ],
  [
    "additionalProperties given as a schema",
    closed({ m: { type: "object", additionalProperties: { type: "string" } } }),
    { path: "$.properties.m", needs: { additionalProperties: false } },
  ],
  [
    "a closed object with no properties",
    closed({ e: { type: "object", additionalProperties: false } }),
    undefined,
  ],
  [
    "an open object with no properties",
    closed({ e: { type: "object" } }),
    { path: "$.properties.e", needs: { additionalProperties: false } },
  ],
  [
    "array items that do not require every property",
    closed({
      l: {
        type: "array",
        items: {
          type: "object",
          properties: { i: { type: "integer" } },
          additionalProperties: false,
        },
      },
    }),
    { path: "$.properties.l.items", needs: { required: ["i"] } },
  ],
  [
    "a property name that needs quoting",
    closed({ "my-key": { type: "object", properties: {} } }),
    { path: '$.properties["my-key"]', needs: { additionalProperties: false } },
  ],
  [
    "a root that is not an object",
    { type: "array", items: { type: "string" } },
    { path: "$", needs: { type: "object", additionalProperties: false } },
  ],
  [
    "an object root without a type",
    { properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
    { path: "$", needs: { type: "object" } },
  ],
  [
    "a closed root whose type is not object",
    closed({ id: { type: "string" } }, { type: "array" }),
    { path: "$", needs: { type: "object" } },
  ],
  [
    'a closed root typed ["object", "null"]',
    closed({ id: { type: "string" } }, { type: ["object", "null"] }),
    { path: "$", needs: { type: "object" } },
  ],
  [
    "an anyOf root",
    { anyOf: [BRANCH, BRANCH] },
    { path: "$", needs: { type: "object", additionalProperties: false, without: ["anyOf"] } },
  ],
  [
    "an object root that also uses anyOf",
    closed({ id: { type: "string" } }, { anyOf: [BRANCH] }),
    { path: "$", needs: { without: ["anyOf"] } },
  ],
  [
    "allOf below the root",
    closed({ x: { allOf: [{ type: "string" }] } }),
    { path: "$.properties.x", needs: { without: ["allOf"] } },
  ],
  // The guide names neither oneOf as supported nor as refused: it is taken.
  ["oneOf below the root", closed({ x: { oneOf: [{ type: "string" }, BRANCH] } }), undefined],
  ...["not", "dependentRequired", "dependentSchemas", "if", "then", "else"].map(
    (keyword): readonly [string, unknown, StrictProblem] => [
      `${keyword} on the root`,
      closed({ id: { type: "string" } }, { [keyword]: {} }),
      { path: "$", needs: { without: [keyword] } },
    ],
  ),
];

test.each(cases)("strictSchemaProblem: %s", (_, schema, expected) => {
  expect(strictSchemaProblem(schema)).toEqual(expected);
});
