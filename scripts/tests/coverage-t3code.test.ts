import { expect, test } from "bun:test";
import { check, render } from "../coverage/t3code.ts";

test("the committed report classifies all actions in the pinned design", () => {
  expect(check().split("\n")[0]).toBe(
    "t3code coverage: 25 rows, works 8, partial 6, spec 2, planned 6, outside 3, unclassified 0",
  );
});

const action = { id: "probe", names: "interruptTurn", meaning: "Stop the turn." };

test("a missing verdict identifies the unclassified action", () => {
  expect(() => render([action])).toThrow("probe: unclassified");
});

test("a works row whose surface lacks the capability fails", () => {
  const verdict = {
    kind: "works" as const,
    op: "thread_send",
    surfaces: ["agy/default"],
    proof: "tests/sdk.test.ts",
    needs: "steer" as const,
  };

  expect(() => render([{ ...action, verdict }])).toThrow("agy/default does not declare steer");
});

test("an existing test that doesn't call the operation is not proof", () => {
  const verdict = {
    kind: "works" as const,
    op: "thread_interrupt",
    surfaces: ["omo"],
    proof: "tests/coverage-t3code.test.ts",
  };

  expect(() => render([{ ...action, verdict }])).toThrow("does not call thread_interrupt");
});

test("a cited repository path that does not exist fails", () => {
  const verdict = {
    kind: "spec" as const,
    waits: ["thread_rewind"],
    topic: "see references/no-such.md",
  };

  expect(() => render([{ ...action, verdict }])).toThrow(
    "cited path does not exist: references/no-such.md",
  );
});

test("a planned row names a slice of the legend, not one made up for it", () => {
  const verdict = { kind: "planned" as const, slice: "compaction", call: "thread_compact" };

  expect(() => render([{ ...action, verdict }])).toThrow(
    "probe: slice compaction is not in the legend",
  );
});

test("a spec row names what it waits on: a pull request's section or a call, not prose", () => {
  const verdict = {
    kind: "spec" as const,
    waits: ["approvals answered through request events"],
    topic: "approvals",
  };

  expect(() => render([{ ...action, verdict }])).toThrow(
    "probe: approvals answered through request events is neither a pull request section nor a call",
  );
});
