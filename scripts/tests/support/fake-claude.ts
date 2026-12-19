#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BAD_JSON_ANSWER,
  FAIL_TEXT,
  holdTurn,
  KIT_ENV,
  KIT_USAGE,
  LAST_BLOCK,
  modesOf,
  recordFact,
  recordLaunch,
  TWO_JSON_ANSWER,
} from "../../src/conformance/protocol.ts";
import { isRecord, type Json } from "../../src/core/disk/files.ts";

// A stand-in for the claude binary at the process boundary. It replays the recorded wire of a
// first turn, a turn with an appended system prompt, a resumed turn or a turn with a JSON schema,
// chosen by the flags it is launched with, and follows the conformance protocol in
// src/conformance/protocol.ts. FAKE_CLAUDE_WIRE names another fixture to replay instead.
const RECORDED_ID = "00000000-0000-4000-8000-000000000001";
const WIRE = join(import.meta.dir, "..", "fixtures", "wire");

const env = process.env;
const args = process.argv.slice(2);
const modes = modesOf(env);
// Under the kit every answer reports the kit's token counts; a test replays the recorded ones.
const usage: Json = env[KIT_ENV.mode] === undefined ? {} : { usage: KIT_USAGE };

const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const emit = (frame: Json): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};

const chosenFixture = (): string => {
  const named = env["FAKE_CLAUDE_WIRE"];
  if (named !== undefined) return named;
  if (flag("--json-schema") !== undefined) return "claude-schema";
  if (flag("--resume") !== undefined) return "claude-resume";
  if (flag("--append-system-prompt") !== undefined) return "claude-append";
  return "claude-first";
};

recordLaunch(env, args);
recordFact(env, { kind: "stdin", text: await Bun.stdin.text() });
const resumed = flag("--resume");
// `--fork-session` copies the resumed session into a new one, which the launch's frames name.
const forked = resumed !== undefined && args.includes("--fork-session");
const session_id = forked ? crypto.randomUUID() : (resumed ?? RECORDED_ID);
if (forked) recordFact(env, { kind: "fork", source: resumed, copy: session_id });
const frames = readFileSync(join(WIRE, `${chosenFixture()}.ndjson`), "utf8")
  .replaceAll(RECORDED_ID, session_id)
  .split("\n")
  .filter((line) => line !== "")
  .map((line): unknown => JSON.parse(line))
  .filter(isRecord);
const init = frames.find((frame) => frame["type"] === "system" && frame["subtype"] === "init");
const middle = frames.filter((frame) => frame !== init && frame["type"] !== "result");
const recorded = frames.find((frame) => frame["type"] === "result") ?? {};
const finish = (fields: Json): void => {
  emit({ ...recorded, ...usage, ...fields });
};

if (init !== undefined) emit(init);
if (modes.has("fail")) {
  finish({ subtype: "error_during_execution", is_error: true, result: FAIL_TEXT });
  process.exit(1);
}
const interrupted = Promise.withResolvers<void>();
let stopped = false;
if (modes.has("hold")) {
  process.on("SIGINT", () => {
    stopped = true;
    interrupted.resolve();
  });
}
await holdTurn(env, interrupted.promise);
if (stopped) {
  finish({ subtype: "error_during_execution", is_error: true, result: "" });
  process.exit(130);
}
for (const frame of middle) emit(frame);
if (modes.has("two_json")) {
  finish({ result: TWO_JSON_ANSWER, structured_output: LAST_BLOCK });
} else if (modes.has("bad_json")) {
  const { structured_output: _dropped, ...kept } = recorded;
  emit({
    ...kept,
    subtype: "error_max_structured_output_retries",
    is_error: true,
    result: BAD_JSON_ANSWER,
  });
} else {
  finish({});
}
process.exit(recorded["is_error"] === true ? 1 : 0);
