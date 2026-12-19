#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BAD_JSON_ANSWER,
  FAIL_TEXT,
  holdTurn,
  KIT_USAGE,
  LAST_BLOCK,
  modesOf,
  recordFact,
  recordLaunch,
  TWO_JSON_ANSWER,
} from "../../src/conformance/protocol.ts";
import { isRecord, type Json } from "../../src/core/disk/files.ts";

// A stand-in for the agy binary at the process boundary. It replays the recorded wire of a first
// turn, a resumed turn or a turn with a JSON schema, chosen by the flags it is launched with, and
// follows the conformance protocol in src/conformance/protocol.ts.
const MODELS = [
  ["gemini-4-neon-high", "Gemini 4 Neon (High)"],
  ["gemini-4-neon-xhigh", "Gemini 4 Neon (XHigh)"],
  ["gemini-4-hydrogen-high", "Gemini 4 Hydrogen (High)"],
  ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)"],
] as const;
const RECORDED_ID = "00000000-0000-4000-8000-000000000001";
const WIRE = join(import.meta.dir, "..", "fixtures", "wire");

const env = process.env;
const args = process.argv.slice(2);
const modes = modesOf(env);

const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const emit = (frame: Json): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};

if (args[0] === "models") {
  console.log("Fetching available models...");
  for (const [id, label] of MODELS) console.log(`${id}\t${label}`);
  process.exit(0);
}

recordLaunch(env, args);
recordFact(env, { kind: "stdin", text: await Bun.stdin.text() });
const conversation_id = flag("--conversation") ?? RECORDED_ID;
const fixture =
  flag("--json-schema") !== undefined
    ? "agy-schema"
    : flag("--conversation") === undefined
      ? "agy-first"
      : "agy-resume";
const frames = readFileSync(join(WIRE, `${fixture}.ndjson`), "utf8")
  .replaceAll(RECORDED_ID, conversation_id)
  .split("\n")
  .filter((line) => line !== "")
  .map((line): unknown => JSON.parse(line))
  .filter(isRecord)
  .filter((frame) => frame["__sent"] === undefined);
const [init, ...rest] = frames;
const recorded = rest.at(-1)?.["result"];
const result: Json = isRecord(recorded) ? recorded : {};
const finish = (fields: Json): void => {
  emit({ event: "result", result: { ...result, usage: KIT_USAGE, ...fields } });
};

if (init !== undefined) emit(init);
if (modes.has("fail")) {
  finish({ status: "ERROR", response: "", error: FAIL_TEXT });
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
  finish({ status: "INTERRUPTED", response: "" });
  process.exit(130);
}
for (const frame of rest.slice(0, -1)) emit(frame);
if (modes.has("two_json")) {
  finish({ status: "SUCCESS", response: TWO_JSON_ANSWER, structured_output: LAST_BLOCK });
} else if (modes.has("bad_json")) {
  const { structured_output: _dropped, ...kept } = result;
  emit({
    event: "result",
    result: {
      ...kept,
      status: "ERROR",
      response: BAD_JSON_ANSWER,
      error: "the answer does not match the JSON schema",
    },
  });
} else {
  finish({});
}
