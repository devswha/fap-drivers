import { test } from "bun:test";
import type { Json } from "../src/core/disk/files.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { inputs } from "../src/ops/fields.ts";
import { ops } from "../src/ops/index.ts";
import { parseInput } from "../src/ops/parse.ts";
import { compare } from "./characterization/baseline.ts";

const target = { thread: "sample" };
const parsers: readonly [string, (input: Json) => object, Json, string][] = [
  ["create", ops.thread_create.parse, { harness: "echo", skills: ["example"] }, "skills"],
  ["list", ops.thread_list.parse, { state: ["idle"], all_scope: true }, "state"],
  ["read", ops.thread_read.parse, { ...target, wait_ms: 1 }, "wait_ms"],
  ["send", ops.thread_send.parse, { ...target, message: "hello" }, "message"],
  ["interrupt", ops.thread_interrupt.parse, { ...target, turn_id: "t0001" }, "turn_id"],
  ["close", ops.thread_close.parse, { ...target, force: false }, "force"],
  ["rename", ops.thread_rename.parse, { ...target, alias: "alias" }, "alias"],
  ["set_model", ops.thread_set_model.parse, { ...target, model: "m2" }, "model"],
  ["set_reasoning", ops.thread_set_reasoning.parse, { ...target, level: "high" }, "level"],
  ["models", ops.models.parse, { harness: "listed", refresh: true }, "refresh"],
  ["fleet_local", ops.fleet_local.parse, { include_archived: false }, "include_archived"],
  ["fleet", ops.fleet.parse, { machines: ["local"], timeout_ms: 0 }, "machines"],
  [
    "events",
    (json) => parseInput(inputs.events, json),
    { ...target, until_idle: true },
    "until_idle",
  ],
];

for (const [name, parse, valid, key] of parsers) {
  for (const [label, input] of Object.entries({
    valid,
    unknown: { ...valid, surprise: true },
    null: { ...valid, [key]: null },
    wrong: { ...valid, [key]: {} },
  })) {
    test(`${name}: ${label}`, async () => {
      let answer;
      try {
        answer = parse(input);
      } catch (error) {
        if (!(error instanceof Refusal)) throw error;
        answer = error.body;
      }
      await compare("params", `${name}/${label}`, answer);
    });
  }
}
