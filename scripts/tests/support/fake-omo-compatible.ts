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
import { asText, isRecord, type Json } from "../../src/core/disk/files.ts";

// A stand-in for `omo --mode rpc` at the process boundary. It replays the recorded first turn
// (tests/fixtures/wire/omo-rpc-first.ndjson) for every prompt and follows the conformance
// protocol in src/conformance/protocol.ts. Like the real engine started from inside an omo
// session, it exits 78 with `trust-load-mismatch` when a PI_, SENPI_ or OMO_ name is set, the
// only exceptions being the thread identifiers passed to older skills
// (OMO_HARNESS_THREAD, OMO_HARNESS_MACHINE; the new FAP_DRIVERS_ names are not OMO_ names).
// Under a preset other than full-access, or with HARNESS_FAKE_ASK set (an `ask` rule of the
// caller's), it asks approval for a tool as the real engine does for `eval`: the turn waits on a
// `select` dialog until an `extension_ui_response` answers it. With HARNESS_FAKE_START_DIALOG set,
// an extension asks a `confirm` while the session starts and does not wait for it, as one that
// asks from a background task does; its answer is read once the session is ready.
// `config agent-dir --json` names HARNESS_FAKE_AGENT_DIR, else tests/fixtures/omo-agent, and
// `--list-models` prints the recorded table (tests/fixtures/wire/omo-list-models.txt); neither
// starts a session, so neither is recorded as a launch.
const IDENTITY = new Set(["OMO_HARNESS_THREAD", "OMO_HARNESS_MACHINE"]);
const RECORDED_SESSION = "00000000-0000-4000-8000-000000000003";
const RECORDED_ANSWER = "pong";
const WIRE = join(import.meta.dir, "..", "fixtures", "wire", "omo-rpc-first.ndjson");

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

const FIXTURES = join(import.meta.dir, "..", "fixtures");
if (args[0] === "config" && args[1] === "agent-dir") {
  const dir = env["HARNESS_FAKE_AGENT_DIR"] ?? join(FIXTURES, "omo-agent");
  process.stdout.write(
    `${JSON.stringify({ version: 1, ok: true, dir, source: "home", rule: "default" })}\n`,
  );
  process.exit(0);
}
if (args[0] === "--list-models") {
  process.stdout.write(readFileSync(join(FIXTURES, "wire", "omo-list-models.txt"), "utf8"));
  process.exit(0);
}

recordLaunch(env, args);
const inherited = Object.keys(env).filter(
  (key) => /^(PI|SENPI|OMO)_/.test(key) && !IDENTITY.has(key),
);
if (inherited.length > 0) {
  process.stderr.write(`trust-load-mismatch: inherited ${inherited.join(", ")}\n`);
  process.exit(78);
}

// `--session` takes a session file (named `<stamp>_<id>.jsonl`) or a session id; `--fork` copies
// that session into a new one, which this child runs.
const idOf = (named: string): string => /_([^_/]+)\.jsonl$/.exec(named)?.[1] ?? named;
const resumed = flag("--session");
const forkedFrom = flag("--fork");
const session = resumed === undefined ? crypto.randomUUID() : idOf(resumed);
if (forkedFrom !== undefined)
  recordFact(env, { kind: "fork", source: idOf(forkedFrom), copy: session });
const recorded = readFileSync(WIRE, "utf8")
  .replaceAll(RECORDED_SESSION, session)
  .split("\n")
  .filter((line) => line !== "")
  .map((line): unknown => JSON.parse(line))
  .filter(isRecord);

const sentAt = (type: string): number =>
  recorded.findIndex((line) => isRecord(line["__sent"]) && line["__sent"]["type"] === type);
const isReply = (line: Json, command: string): boolean =>
  line["type"] === "response" && line["command"] === command;
const dataOf = (command: string): Json => {
  const data = recorded.find((line) => isReply(line, command))?.["data"];
  return isRecord(data) ? data : {};
};

const promptSent = sentAt("prompt");
const promptReply = recorded.findIndex((line) => isReply(line, "prompt"));
const settled = recorded.findIndex((line) => line["type"] === "agent_settled");
const startup = recorded.slice(1, promptSent).filter((line) => line["type"] !== "response");
const beforeReply = recorded.slice(promptSent + 1, promptReply);
const turnFrames = recorded.slice(promptReply + 1, settled + 1);
const stateData = dataOf("get_state");
// Under the kit the stats report the kit's token counts; a test replays the recorded ones.
const statsData =
  env[KIT_ENV.mode] === undefined
    ? dataOf("get_session_stats")
    : {
        ...dataOf("get_session_stats"),
        tokens: {
          input: KIT_USAGE.input_tokens,
          output: KIT_USAGE.output_tokens,
          cacheRead: KIT_USAGE.cache_read_tokens,
          total: KIT_USAGE.total_tokens,
        },
      };
const admission = dataOf("prompt");

// The recorded answer streams as one text delta; every other frame is replayed unchanged.
const withAnswer = (frame: Json, answer: string): Json => {
  const event = frame["assistantMessageEvent"];
  if (frame["type"] !== "message_update" || !isRecord(event)) return frame;
  if (event["type"] === "text_delta")
    return { ...frame, assistantMessageEvent: { ...event, delta: answer } };
  if (event["type"] === "text_end")
    return { ...frame, assistantMessageEvent: { ...event, content: answer } };
  return frame;
};

const answerFor = (steers: readonly string[]): string => {
  const base = modes.has("two_json")
    ? TWO_JSON_ANSWER
    : modes.has("bad_json")
      ? BAD_JSON_ANSWER
      : RECORDED_ANSWER;
  return `${base}${steers.map((text) => ` steer: ${text}`).join("")}`;
};

type Turn = { readonly steers: string[]; readonly abort: () => void; aborted: boolean };
const asks =
  env["HARNESS_FAKE_ASK"] !== undefined ||
  (flag("--permission-preset") ?? "full-access") !== "full-access";
const dialogs = new Map<string, () => void>();

const ask = (request: Json): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const id = crypto.randomUUID();
  dialogs.set(id, resolve);
  emit({ type: "extension_ui_request", id, ...request });
  return promise;
};
let active: Turn | undefined;
let lastAnswer = "";
let ready = false;
let settledTurns = 0;

const reply = (id: unknown, command: string, rest: Json): void => {
  emit({ ...(id === undefined ? {} : { id }), type: "response", command, ...rest });
};

const refuse = (id: unknown, command: string, errorCode: string, error: string): void => {
  reply(id, command, { success: false, error, errorCode });
};

const runTurn = async (id: unknown, clientMessageId: string): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const turn: Turn = { steers: [], abort: resolve, aborted: false };
  active = turn;
  for (const frame of beforeReply) emit(frame);
  const admitted = { ...admission, clientMessageId };
  const ids = isRecord(admission["admission"]) ? admission["admission"] : {};
  reply(id, "prompt", {
    success: true,
    data: { ...admitted, admission: { ...ids, clientMessageId } },
  });
  if (asks)
    await ask({
      method: "select",
      title: "Permission required: eval\n\nTool: eval\n\nPatterns:\n  - *",
      options: ["Allow once", "Allow always", "Deny", "Deny with feedback"],
      toolCallId: "toolu_fake_eval",
    });
  await holdTurn(env, promise);
  if (turn.aborted) {
    emit({ type: "agent_end", messages: [] });
    emit({ type: "agent_settled" });
  } else {
    const answer = answerFor(turn.steers);
    lastAnswer = answer;
    for (const frame of turnFrames) emit(withAnswer(frame, answer));
  }
  active = undefined;
  settledTurns += 1;
};

const handle = (frame: Json): void => {
  const id = frame["id"];
  const type = asText(frame["type"]) ?? "";
  switch (type) {
    case "get_state":
      if (!ready) {
        ready = true;
        for (const line of startup) emit(line);
        recordFact(env, { kind: "ready" });
      }
      reply(id, type, { success: true, data: stateData });
      return;
    case "prompt":
      if (active !== undefined) {
        refuse(id, type, "streaming", "the agent is already streaming");
      } else if (modes.has("fail")) {
        refuse(id, type, "provider_credentials_missing", FAIL_TEXT);
      } else {
        void runTurn(id, asText(frame["clientMessageId"]) ?? "");
      }
      return;
    case "steer":
      if (active === undefined || modes.has("ignore_steer")) {
        refuse(id, type, "turn_conflict", "no turn is running");
      } else {
        active.steers.push(asText(frame["message"]) ?? "");
        reply(id, type, { success: true, data: { disposition: "queued" } });
      }
      return;
    case "abort":
      if (active !== undefined) {
        active.aborted = true;
        active.abort();
      }
      reply(id, type, { success: true });
      return;
    case "extension_ui_response": {
      const answered = dialogs.get(asText(id) ?? "");
      if (answered === undefined) return;
      dialogs.delete(asText(id) ?? "");
      answered();
      reply(id, type, { success: true });
      return;
    }
    case "get_last_assistant_text":
      reply(id, type, { success: true, data: { text: lastAnswer } });
      return;
    case "get_session_stats":
      reply(id, type, { success: true, data: statsData });
      return;
    default:
      refuse(id, type, "unknown_command", `unknown command ${type}`);
  }
};

if (env["HARNESS_FAKE_START_DIALOG"] !== undefined)
  void ask({ method: "confirm", title: "Trust this folder?", message: "Its extensions run code." });

for await (const line of console) {
  if (line.trim() === "") continue;
  recordFact(env, { kind: "stdin", text: line });
  const frame: unknown = JSON.parse(line);
  if (settledTurns > 0) await holdReply(env);
  if (isRecord(frame)) handle(frame);
}
// The engine ends its session when its input closes, a held turn included.
process.exit(0);
