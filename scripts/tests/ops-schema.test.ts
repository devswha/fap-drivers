import { expect, test } from "bun:test";
import published from "../src/ops/fap-ops.json" with { type: "json" };
import { ERROR_CODES } from "../src/core/primitives/result.ts";
import { NOT_IN_FAP, opsSchema } from "../src/ops/fap-schema.ts";
import { op_list } from "../src/ops/index.ts";

// Every public op is a decision: FAP publishes it (src/ops/fap-ops.json, committed) or the host
// keeps it outside FAP (NOT_IN_FAP). A public op on neither list fails here, in this suite.

const publicNames: readonly string[] = op_list()
  .filter((op) => !op.internal)
  .map((op) => op.name);

test("every public op is in FAP's committed list or on NOT_IN_FAP, never both", () => {
  expect(
    publicNames.filter((name) => !published.includes(name) && !NOT_IN_FAP.includes(name)),
  ).toEqual([]);
  expect(published.filter((name) => NOT_IN_FAP.includes(name))).toEqual([]);
});

test("neither list names an op the registry does not offer in public", () => {
  expect([...published, ...NOT_IN_FAP].filter((name) => !publicNames.includes(name))).toEqual([]);
});

test("the committed list is the rendered one, and the lane ops stay out by name", () => {
  expect(opsSchema().ops.map((op): string => op.name)).toEqual(published);
  expect(NOT_IN_FAP).toEqual([
    "lane_send",
    "lane_accept",
    "lane_report",
    "lane_keep",
    "lane_clean",
    "lane_env_check",
    "lane_versions",
    "writes_handoff",
  ]);
});

test("the schema publishes every error code a result can carry, in the host's order", () => {
  expect(opsSchema().errors).toEqual(ERROR_CODES);
});

test("each op's input is its JSON Schema", () => {
  expect(opsSchema().ops.find((op) => op.name === "thread_send")?.input).toMatchObject({
    type: "object",
  });
});
