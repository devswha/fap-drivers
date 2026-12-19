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
} from "../../src/conformance/protocol.ts";
import { isRecord, type Json } from "../../src/core/disk/files.ts";

// A stand-in for `codex exec --json` at the process boundary. It replays the recorded wire of a
// first turn, or of a resumed one when launched with `resume <id>`, and follows the conformance
// protocol in src/conformance/protocol.ts. FAKE_CODEX_WIRE names another fixture to replay whole.
const RECORDED_ID = "00000000-0000-4000-8000-000000000001";
const WIRE = join(import.meta.dir, "..", "fixtures", "wire");

const env = process.env;
const args = process.argv.slice(2);
const modes = modesOf(env);
// Under the kit the turn reports the kit's token counts; a test replays the recorded ones.
const kitUsage = {
  input_tokens: KIT_USAGE.input_tokens,
  cached_input_tokens: KIT_USAGE.cache_read_tokens,
  output_tokens: KIT_USAGE.output_tokens,
  reasoning_output_tokens: KIT_USAGE.thinking_tokens,
};
const underKit = env[KIT_ENV.mode] !== undefined;

const emit = (frame: Json): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};

const replay = (fixture: string, id: string): Json[] =>
  readFileSync(join(WIRE, `${fixture}.ndjson`), "utf8")
    .replaceAll(RECORDED_ID, id)
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);

const answer = (text: string): Json => ({
  type: "item.completed",
  item: { id: "item_9", type: "agent_message", text },
});

// A codex from before the app server: the subcommand is unknown, so it fails at once.
if (args[0] === "app-server") {
  process.stderr.write("error: unrecognized subcommand 'app-server'\n");
  process.exit(2);
}

recordLaunch(env, args);
recordFact(env, { kind: "stdin", text: await Bun.stdin.text() });
// `exec fork <source>` copies the source into a new session, which this launch's frames name.
const forkAt = args.indexOf("fork");
const resumeAt = args.indexOf("resume");
const at = forkAt === -1 ? resumeAt : forkAt;
const named_source = at === -1 ? undefined : args[at + 1];
const session = forkAt !== -1 ? crypto.randomUUID() : (named_source ?? RECORDED_ID);
if (forkAt !== -1 && named_source !== undefined)
  recordFact(env, { kind: "fork", source: named_source, copy: session });
const named = env["FAKE_CODEX_WIRE"];

if (named !== undefined) {
  const frames = replay(named, session);
  for (const frame of frames) emit(frame);
  process.exit(frames.some((frame) => frame["type"] === "turn.failed") ? 1 : 0);
}

const [started, ...rest] = replay(at === -1 ? "codex-first" : "codex-resume", session);
if (started !== undefined) emit(started);
if (modes.has("fail")) {
  emit({ type: "error", message: FAIL_TEXT });
  emit({ type: "turn.failed", error: { message: FAIL_TEXT } });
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
if (stopped) process.exit(130);
const completed = rest.at(-1);
const middle = rest.slice(0, -1);
const isAnswer = (frame: Json): boolean =>
  isRecord(frame["item"]) && frame["item"]["type"] === "agent_message";
if (modes.has("two_json") || modes.has("bad_json")) {
  for (const frame of middle.filter((candidate) => !isAnswer(candidate))) emit(frame);
  emit(answer(modes.has("two_json") ? JSON.stringify(LAST_BLOCK) : BAD_JSON_ANSWER));
} else {
  for (const frame of middle) emit(frame);
}
if (completed !== undefined) emit(underKit ? { ...completed, usage: kitUsage } : completed);
