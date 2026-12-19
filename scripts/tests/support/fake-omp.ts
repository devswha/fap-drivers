#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BAD_JSON_ANSWER,
  FAIL_TEXT,
  holdReply,
  holdTurn,
  KIT_ENV,
  KIT_USAGE,
  modesOf,
  recordFact,
  recordLaunch,
  TWO_JSON_ANSWER,
} from "../../src/conformance/protocol.ts";
import { isRecord, type Json } from "../../src/core/disk/files.ts";

// A stand-in for `omp --mode rpc` at the process boundary. Every prompt replays the recorded rpc
// turn of omp-rpc-first.ndjson with the prompt, its id, the answer and the session put in, and the
// fake follows the conformance protocol in src/conformance/protocol.ts. Switches of its own:
//   FAKE_OMP_WIRE=model_error  the turn replays the assistant failure of
//                              omp-json-model-error.ndjson and a `prompt_result` with a bare
//                              `status: "error"`, so the upstream text is only in the message;
//   FAKE_OMP_WIRE=v17          a turn ends the way omp before 18 ends it: `agent_end`, no
//                              `prompt_result` and no `session_settled`.
//   FAKE_OMP_EXIT=<code>       the process exits with that code right after acking a prompt.
// Every `get_state` reply carries this launch's session, as the real omp's do before any prompt.
const WIRE = join(import.meta.dir, "..", "fixtures", "wire");
const RECORDED_PROMPT = '"Reply with exactly the single word: pong"';
const RECORDED_ID = "00000000-0000-4000-8000-000000000002";
const RECORDED_FILE = `/home/user/.omp/agent/sessions/--work--/2026-11-22T15-25-55-605Z_${RECORDED_ID}.jsonl`;

const env = process.env;
const args = process.argv.slice(2);
const modes = modesOf(env);
// Under the kit the stats report the kit's token counts; a test replays the recorded ones.
const kitTokens = {
  input: KIT_USAGE.input_tokens,
  output: KIT_USAGE.output_tokens,
  reasoning: KIT_USAGE.thinking_tokens,
  cacheRead: KIT_USAGE.cache_read_tokens,
  total: KIT_USAGE.total_tokens,
};
const underKit = env[KIT_ENV.mode] !== undefined;

const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};

const lines = (fixture: string): string[] =>
  readFileSync(join(WIRE, `${fixture}.ndjson`), "utf8")
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith('{"__sent"'));

const parse = (line: string): Json => {
  const frame: unknown = JSON.parse(line);
  return isRecord(frame) ? frame : {};
};

const emit = (frame: Json): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};

const resumed = flag("--resume");
const sessionId = resumed?.match(/_([^_/]+)\.jsonl$/)?.[1] ?? resumed ?? crypto.randomUUID();
const sessionFile = resumed ?? RECORDED_FILE.replace(RECORDED_ID, sessionId);
const recorded = lines("omp-rpc-first");
const ackAt = recorded.findIndex((line) => line.includes('"command":"prompt"'));
const runAt = recorded.findIndex((line) => line.includes('"role":"assistant"'));
const resultAt = recorded.findIndex((line) => line.includes('"type":"prompt_result"'));
const replies = new Map(
  recorded.slice(resultAt + 2).map((line) => {
    const frame = parse(
      line.replaceAll(RECORDED_FILE, sessionFile).replaceAll(RECORDED_ID, sessionId),
    );
    return [String(frame["command"]), frame] as const;
  }),
);
const failed = lines("omp-json-model-error").filter((line) => line.includes('"role":"assistant"'));
const recordedError = failed[0]?.match(/"errorMessage":("(?:[^"\\]|\\.)*")/)?.[1] ?? '""';

const answerOf = (message: string): string => {
  if (modes.has("two_json")) return TWO_JSON_ANSWER;
  if (modes.has("bad_json")) return BAD_JSON_ANSWER;
  return `omp: ${message}`;
};

const replay = (id: string, frames: readonly string[], message: string, answer: string): void => {
  for (const line of frames) {
    const frame = parse(
      line
        .replaceAll(RECORDED_PROMPT, JSON.stringify(message))
        .replaceAll('"pong"', JSON.stringify(answer)),
    );
    emit(frame["id"] === "p1" ? { ...frame, id } : frame);
  }
};

const settle = (id: string, status: string, extra: Json): void => {
  emit({ type: "prompt_result", id, agentInvoked: true, status, ...extra, sessionSettled: true });
  emit({ type: "session_settled" });
};

// Under `--approval-mode always-ask` omp asks before each tool call with a `select` titled
// `Allow tool: <tool>`, as recorded from omp 18.12; this stand-in asks for one write and one bash
// call per turn and puts what it was allowed to do into its answer.
const asking = flag("--approval-mode") === "always-ask";
const dialogs = new Map<string, (value: string) => void>();
const dialog = (title: string, options: readonly string[]): Promise<string> => {
  const { promise, resolve } = Promise.withResolvers<string>();
  const id = crypto.randomUUID();
  dialogs.set(id, resolve);
  emit({ type: "extension_ui_request", id, method: "select", title, options });
  return promise;
};
const approve = (tool: string, detail: string): Promise<string> =>
  dialog(`Allow tool: ${tool}\n${detail}`, ["Approve", `Approve ${tool} for this session`, "Deny"]);

type Turn = { readonly steers: string[]; readonly abort: () => void; aborted: boolean };
let active: Turn | undefined;
let lastAnswer = "";
let settledTurns = 0;

const run = async (id: string, message: string): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const turn: Turn = { steers: [], abort: resolve, aborted: false };
  active = turn;
  replay(id, recorded.slice(1, ackAt + 1), message, "");
  const exit = env["FAKE_OMP_EXIT"];
  if (exit !== undefined) process.exit(Number(exit));
  replay(id, recorded.slice(ackAt + 1, runAt), message, "");
  const tools = asking
    ? [
        `write ${await approve("write", "Path: b.txt")}`,
        `bash ${await approve("bash", "Command: echo ran > c.txt")}`,
      ]
    : [];
  await holdTurn(env, promise);
  active = undefined;
  lastAnswer = "";
  if (turn.aborted) {
    settle(id, "aborted", {});
  } else if (modes.has("fail")) {
    for (const line of failed)
      emit(parse(line.replaceAll(recordedError, JSON.stringify(FAIL_TEXT))));
    settle(id, "error", { error: { message: FAIL_TEXT, retryable: false } });
  } else if (env["FAKE_OMP_WIRE"] === "model_error") {
    for (const line of failed) emit(parse(line));
    settle(id, "error", {});
  } else {
    lastAnswer = `${answerOf(message)}${turn.steers.map((text) => ` steer: ${text}`).join("")}${tools.map((tool) => ` ${tool}`).join("")}`;
    if (env["FAKE_OMP_WIRE"] === "v17") {
      // omp before 18: the turn's frames, then `agent_end`, and no `prompt_result`.
      replay(id, recorded.slice(runAt, resultAt), message, lastAnswer);
      const content = [{ type: "text", text: lastAnswer }];
      emit({ type: "agent_end", messages: [{ role: "assistant", content, stopReason: "stop" }] });
    } else replay(id, recorded.slice(runAt, resultAt + 2), message, lastAnswer);
  }
  settledTurns += 1;
};

const answer = (id: string, command: string): void => {
  const reply = replies.get(command) ?? { type: "response", command, success: true };
  const data = command === "get_last_assistant_text" ? { data: { text: lastAnswer } } : {};
  const session =
    command === "get_state"
      ? {
          data: {
            ...(isRecord(reply["data"]) ? reply["data"] : {}),
            sessionId,
            sessionFile,
          },
        }
      : {};
  const stats =
    underKit && command === "get_session_stats"
      ? { data: { ...(isRecord(reply["data"]) ? reply["data"] : {}), tokens: kitTokens } }
      : {};
  emit({ ...reply, ...data, ...session, ...stats, id });
};

const steer = (id: string, message: string): void => {
  const applied = active !== undefined && !modes.has("ignore_steer");
  if (applied) active?.steers.push(message);
  emit({
    id,
    type: "response",
    command: "steer",
    success: applied,
    ...(applied ? {} : { error: "no running turn takes the steer" }),
  });
};

recordLaunch(env, args);
recordFact(env, { kind: "ready" });
emit(parse(recorded[0] ?? '{"type":"ready"}'));
for await (const line of console) {
  if (line.trim() === "") continue;
  recordFact(env, { kind: "stdin", text: line });
  const frame = parse(line);
  const id = typeof frame["id"] === "string" ? frame["id"] : "";
  const command = String(frame["type"]);
  if (settledTurns > 0) await holdReply(env);
  switch (command) {
    case "prompt":
      void run(id, String(frame["message"]));
      break;
    case "steer":
      steer(id, String(frame["message"]));
      break;
    case "extension_ui_response": {
      const value = frame["cancelled"] === true ? "Cancelled" : String(frame["value"]);
      dialogs.get(id)?.(value);
      dialogs.delete(id);
      break;
    }
    case "abort":
      if (active !== undefined) {
        active.aborted = true;
        active.abort();
      }
      emit({ type: "response", command, success: true });
      break;
    default:
      answer(id, command);
  }
}
