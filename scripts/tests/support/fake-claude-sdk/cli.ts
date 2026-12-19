import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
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
  startOf,
  TWO_JSON_ANSWER,
} from "../../../src/conformance/protocol.ts";
import { asText, isRecord, type Json } from "../../../src/core/disk/files.ts";
import { forkedFrom, PROBE_ENV, remember } from "./sessions.ts";

// A stand-in for Claude Code as the Agent SDK drives it: stream-json in and out, control requests
// answered, frames replayed from tests/fixtures/wire/claude-sdk-*.ndjson. It follows the
// conformance protocol (src/conformance/protocol.ts). A user message that arrives while a turn
// runs joins that turn, as priority "next" does on a real run; with `ignore_steer` it stays queued
// until a cancel confirms it dropped, or with FAKE_CLAUDE_SDK_CANCEL=late it runs right after the
// result and the cancel comes too late. FAKE_CLAUDE_SDK_ASK names a tool every turn asks for;
// in `approve` mode every turn asks for one tool of each approval kind.

const WIRE = join(import.meta.dir, "..", "..", "fixtures", "wire");
const recorded = (name: string): Json[] =>
  readFileSync(join(WIRE, `${name}.ndjson`), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);
const replyOf = (frame: Json | undefined): Json => {
  const response = frame?.["response"];
  const body = isRecord(response) ? response["response"] : undefined;
  return isRecord(body) ? body : {};
};
const INITIALIZED = replyOf(
  recorded("claude-sdk-startup").find((f) => f["type"] === "control_response"),
);
const FIRST = recorded("claude-sdk-first");
const ASSISTANT = FIRST.find((frame) => frame["type"] === "assistant") ?? {};
const RESULT = FIRST.find((frame) => frame["type"] === "result") ?? {};

const env = process.env;
const args = process.argv.slice(2);
const modes = modesOf(env);
const flag = (name: string): string | undefined => {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args[at + 1];
};
const setting = (name: string): string | undefined =>
  args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);

let model = setting("--model") ?? "default";
let effort = setting("--effort");
const session = flag("--resume") ?? crypto.randomUUID();
const schema = flag("--json-schema") !== undefined;
const ask = env["FAKE_CLAUDE_SDK_ASK"];
const lateCancel = ["late", "reject"].includes(env["FAKE_CLAUDE_SDK_CANCEL"] ?? "");
const cutLate = env["FAKE_CLAUDE_SDK_EOF"] === "late";
// Claude Code reports the cost of its whole process on every result, and what this one added.
const PER_RESULT = 0.001;
let results = 0;
const usage = env[KIT_ENV.mode] === undefined ? {} : { usage: KIT_USAGE };

const emit = (frame: Json): void => {
  process.stdout.write(`${JSON.stringify(frame)}\n`);
};
const reply = (request_id: string, response: Json = {}): void => {
  emit({ type: "control_response", response: { subtype: "success", request_id, response } });
};
const lifecycle = (command_uuid: string, state: string): void => {
  emit({ type: "command_lifecycle", command_uuid, state, session_id: session });
};

type Running = { readonly uuids: string[]; readonly stop: () => void };
let running: Running | undefined;
const queued = new Map<string, string>();
const toolAnswers = new Map<string, (answer: Json) => void>();

// One tool per approval kind, as the sdk surface classifies them.
const APPROVALS = [
  ["command", "Bash"],
  ["file_change", "Write"],
  ["permission", "ExitPlanMode"],
  ["question", "AskUserQuestion"],
  ["other", "WebFetch"],
] as const;

const askTool = async (tool: string): Promise<"allow" | "decline"> => {
  const request_id = crypto.randomUUID();
  const input = { command: "echo hi" };
  emit({
    ...ASSISTANT,
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id: request_id, name: tool, input }],
    },
  });
  const { promise, resolve } = Promise.withResolvers<Json>();
  toolAnswers.set(request_id, resolve);
  emit({
    type: "control_request",
    request_id,
    request: { subtype: "can_use_tool", tool_name: tool, input },
  });
  const answer = await promise;
  const allowed = answer["behavior"] === "allow";
  const content = allowed ? "hi" : (asText(answer["message"]) ?? "denied");
  emit({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: request_id, content, is_error: !allowed }],
    },
  });
  return allowed ? "allow" : "decline";
};

const answerFields = (): Json => {
  if (modes.has("two_json")) return { result: TWO_JSON_ANSWER, structured_output: LAST_BLOCK };
  if (modes.has("bad_json")) {
    return {
      subtype: "error_max_structured_output_retries",
      is_error: true,
      result: BAD_JSON_ANSWER,
    };
  }
  return schema ? { structured_output: { word: "PONG" } } : {};
};

const finish = async (uuids: readonly string[], fields: Json): Promise<void> => {
  results += 1;
  emit({
    ...RESULT,
    ...usage,
    session_id: session,
    user_message_uuids: uuids,
    modelUsage: { [model]: {} },
    total_cost_usd: PER_RESULT * results,
    model_usage_since_last_result: { [model]: { costUSD: PER_RESULT } },
    ...fields,
  });
  for (const uuid of uuids) lifecycle(uuid, "completed");
};

const runTurn = async (uuid: string, text: string): Promise<void> => {
  const interrupted = Promise.withResolvers<void>();
  let stopped = false;
  const turn: Running = {
    uuids: [uuid],
    stop: () => {
      stopped = true;
      interrupted.resolve();
    },
  };
  running = turn;
  remember(process.cwd(), session, text);
  lifecycle(uuid, "started");
  emit({ type: "system", subtype: "init", session_id: session, model, cwd: "/work" });
  if (modes.has("fail")) {
    await finish(turn.uuids, {
      subtype: "error_during_execution",
      is_error: true,
      result: FAIL_TEXT,
    });
  } else {
    await holdTurn(env, interrupted.promise);
    if (!stopped && ask !== undefined) await askTool(ask);
    if (!stopped && modes.has("approve")) {
      for (const [request, tool] of APPROVALS) {
        recordFact(env, { kind: "approval", request, decision: await askTool(tool) });
      }
    }
    if (stopped) {
      await finish(turn.uuids, { subtype: "error_during_execution", is_error: true, result: "" });
    } else {
      emit({ ...ASSISTANT, session_id: session });
      await finish(turn.uuids, answerFields());
    }
  }
  running = undefined;
  if (!lateCancel) return;
  for (const [late, message] of [...queued]) {
    queued.delete(late);
    if (cutLate) {
      lifecycle(late, "started");
      process.exit(0);
    }
    await runTurn(late, message);
  }
};

// A conversation is launched when its first prompt arrives; a process that never gets one only
// answered a model or account probe.
let launched = false;
let turns = Promise.resolve();
// Recorded as the first prompt is read, before its stdin fact: the kit takes the launch a prompt
// ran under from that prompt's own process, ahead of the prompt.
const launch = (): void => {
  if (launched) return;
  launched = true;
  recordLaunch(env, args, "sdk");
  const source = forkedFrom(process.cwd(), session);
  if (source !== undefined) recordFact(env, { kind: "fork", source, copy: session });
};
const onUser = (frame: Json): void => {
  const message = frame["message"];
  const text = (isRecord(message) ? asText(message["content"]) : undefined) ?? "";
  const uuid = asText(frame["uuid"]) ?? crypto.randomUUID();
  lifecycle(uuid, "queued");
  const current = running;
  if (current === undefined) {
    turns = turns.then(() => runTurn(uuid, text));
  } else if (modes.has("ignore_steer")) {
    queued.set(uuid, text);
  } else {
    current.uuids.push(uuid);
    remember(process.cwd(), session, text);
    lifecycle(uuid, "started");
  }
};

const onControl = (request_id: string, request: Json): void => {
  switch (request["subtype"]) {
    case "initialize":
      recordFact(env, { kind: "ready" });
      return reply(request_id, INITIALIZED);
    case "interrupt":
      running?.stop();
      return reply(request_id, { still_queued: [] });
    case "apply_flag_settings": {
      const settings = request["settings"];
      const level = isRecord(settings) ? settings["effortLevel"] : undefined;
      effort = typeof level === "string" ? level : undefined;
      return reply(request_id);
    }
    case "set_model":
      model = asText(request["model"]) ?? "default";
      return reply(request_id);
    case "cancel_async_message": {
      const cancelled = queued.delete(asText(request["message_uuid"]) ?? "");
      return reply(request_id, { cancelled });
    }
    default:
      return reply(request_id);
  }
};

if (env[PROBE_ENV] === "1") {
  const started_at = startOf(process.pid);
  recordFact(env, { kind: "probe", ...(started_at === undefined ? {} : { started_at }) });
}
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const frame: unknown = JSON.parse(line);
  if (isRecord(frame) && frame["type"] === "user") launch();
  recordFact(env, { kind: "stdin", text: line });
  // What a prompt runs with is fixed when it is read: the client applies a change before it sends.
  // A message that arrives while a turn runs is a steer, not a prompt of its own.
  if (isRecord(frame) && frame["type"] === "user" && running === undefined) {
    recordFact(env, { kind: "settings", model, reasoning: effort ?? "" });
  }
  if (!isRecord(frame)) return;
  const request = frame["request"];
  const response = frame["response"];
  if (frame["type"] === "control_request" && isRecord(request)) {
    onControl(String(frame["request_id"]), request);
  } else if (frame["type"] === "control_response" && isRecord(response)) {
    const body = response["response"];
    toolAnswers.get(String(response["request_id"]))?.(isRecord(body) ? body : {});
  } else if (frame["type"] === "user") {
    onUser(frame);
  }
});
lines.on("close", () => {
  void turns.then(() => process.exit(0));
});
