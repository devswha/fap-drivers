#!/usr/bin/env bun
import {
  BAD_JSON_ANSWER,
  FAIL_TEXT,
  holdTurn,
  KIT_USAGE,
  modesOf,
  recordFact,
  recordLaunch,
  TWO_JSON_ANSWER,
} from "../../src/conformance/protocol.ts";
import { isRecord } from "../../src/core/disk/files.ts";

const args = process.argv.slice(2);
const env = process.env;
const modes = modesOf(env);
recordLaunch(env, args);
const text = await Bun.stdin.text();
recordFact(env, { kind: "stdin", text });
const wire = await Bun.file(new URL("../fixtures/wire/fx-first.ndjson", import.meta.url)).text();
const frames = wire
  .trim()
  .split("\n")
  .map((line): unknown => JSON.parse(line))
  .filter(isRecord);
const start = frames[1];
const result = frames[2];
console.log(JSON.stringify(start));
await holdTurn(env, new Promise<void>(() => undefined));
if (modes.has("fail")) {
  console.log(
    JSON.stringify({
      ...result,
      exit_code: 1,
      error: FAIL_TEXT,
      output: "partial",
      final_output: "",
    }),
  );
  process.exit(1);
}
if (text === "tool") {
  console.log(
    JSON.stringify({
      type: "tool_start",
      call_id: "c1",
      name: "shell",
      arguments: { command: "false" },
    }),
  );
  console.log(
    JSON.stringify({
      type: "tool_end",
      call_id: "c1",
      name: "shell",
      status: "failed",
      error: "exit 1",
    }),
  );
}
const answer = modes.has("two_json")
  ? TWO_JSON_ANSWER
  : modes.has("bad_json")
    ? BAD_JSON_ANSWER
    : "READY";
console.log(
  JSON.stringify({
    ...result,
    usage: KIT_USAGE,
    output: "earlier " + answer,
    final_output: answer,
  }),
);
