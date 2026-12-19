import { expect, test } from "bun:test";
import { checkStructured } from "../src/core/content/structured.ts";

const fenced = (value: unknown): string => `Done.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`;

const OK = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
} as const;

test("a prompted answer that is JSON but breaks the schema is a structured error, not output", () => {
  expect(checkStructured(fenced({ ok: "no" }), OK)).toEqual({
    kind: "error",
    error:
      "the answer's JSON value does not satisfy json_schema at $.ok: expected boolean, got string",
  });
  expect(checkStructured(fenced({}), OK)).toMatchObject({
    kind: "error",
    error: expect.stringContaining('missing required property "ok"'),
  });
  expect(checkStructured(fenced({ ok: true }), OK)).toEqual({ kind: "value", value: { ok: true } });
});

const REPORT = {
  type: "object",
  $defs: { level: { enum: ["low", "high"] } },
  properties: {
    items: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: { level: { $ref: "#/$defs/level" } },
        additionalProperties: false,
      },
    },
    count: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] },
  },
  additionalProperties: false,
} as const;

test.each([
  [{ items: [{ level: "low" }], count: 3 }, undefined],
  [{ items: [{ level: "low" }], count: null }, undefined],
  [{ items: [{ level: "mid" }] }, "$.items[0].level"],
  [{ items: [{ level: "low", extra: 1 }] }, "$.items[0]"],
  [{ items: [] }, "$.items"],
  [{ items: [{ level: "low" }], count: -1 }, "$.count"],
  [{ items: [{ level: "low" }], count: 1.5 }, "$.count"],
  [{ items: [{ level: "low" }], other: true }, "$"],
])("%j breaks the schema at %p", (value, path) => {
  const checked = checkStructured(fenced(value), REPORT);

  expect(checked.kind === "error" ? checked.error.split(": ")[0] : undefined).toBe(
    path === undefined
      ? undefined
      : `the answer's JSON value does not satisfy json_schema at ${path}`,
  );
});
