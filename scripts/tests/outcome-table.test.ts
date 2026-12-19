import { expect, test } from "bun:test";
import { Refusal } from "../src/core/primitives/result.ts";
import { outcomeOf, type Op } from "../src/device/omo-outcome.ts";

// What each code omo 5.1.83 raises means for each op that can get it, written out here rather
// than read from the table it checks.

const ALL: readonly Op[] = [
  "send",
  "interrupt",
  "close",
  "rename",
  "set_model",
  "set_reasoning",
  "create",
];
const BUT_SEND = ALL.filter((op) => op !== "send");

const ROWS: readonly (readonly [string, readonly Op[], "not_delivered" | "unknown" | "opened"])[] =
  [
    ["already_answered", ALL, "not_delivered"],
    ["answer_in_progress", ALL, "not_delivered"],
    ["binding_conflict", ALL, "not_delivered"],
    ["binding_inactive", ALL, "not_delivered"],
    ["binding_mismatch", ALL, "not_delivered"],
    ["stale_revision", ALL, "not_delivered"],
    ["stale_token", ALL, "not_delivered"],
    ["cursor_stale", ALL, "not_delivered"],
    ["gateway_schema_too_new", ALL, "not_delivered"],
    ["chain_count_limit", ["send"], "not_delivered"],
    ["loop_detected", ["send"], "not_delivered"],
    ["queue_full", ["send"], "not_delivered"],
    ["overloaded", ["send"], "unknown"],
    ["overloaded", BUT_SEND, "not_delivered"],
    ["device_offline", ALL, "not_delivered"],
    ["relay_requires_paid_plan", ALL, "not_delivered"],
    ["name_conflict", ["create"], "not_delivered"],
    ["foreign_live_owner", ["close"], "unknown"],
    ["turn_active", ["close"], "unknown"],
    ["thinking_level_unsupported", ["set_reasoning"], "not_delivered"],
    ["thinking_level_unsupported", ["set_model"], "unknown"],
    ["prompt_not_started", ["create"], "opened"],
    ["prompt_not_started", ["send"], "unknown"],
    ["idempotency_in_progress", ALL, "unknown"],
    ["transport_closed", ALL, "unknown"],
    ["approval_route_locked", ALL, "unknown"],
    ["approval_unavailable", ALL, "unknown"],
    ["orphaned", ALL, "unknown"],
  ];

for (const [code, ops, outcome] of ROWS) {
  for (const op of ops) {
    test(`omo's ${code} answering ${op} means ${outcome}`, () => {
      const refusal = new Refusal("unsupported", code, { details: { tool_code: code } });

      expect(outcomeOf(op, refusal)).toBe(outcome);
    });
  }
}

test("this harness's refusals of a send before it queues anything are not delivered", () => {
  const env = new Refusal("unsupported", "env", { details: { reason: "env_not_applied" } });
  const changed = new Refusal("unsupported", "env", {
    details: { reason: "env_changed_while_running" },
  });
  const turn = new Refusal("expected_turn_mismatch", "turn");

  expect([env, changed, turn].map((refusal) => outcomeOf("send", refusal))).toEqual([
    "not_delivered",
    "not_delivered",
    "not_delivered",
  ]);
});
