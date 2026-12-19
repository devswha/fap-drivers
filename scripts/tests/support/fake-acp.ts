#!/usr/bin/env bun
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import {
  BAD_JSON_ANSWER,
  FAIL_TEXT,
  holdReply,
  holdTurn,
  KIT_USAGE,
  modesOf,
  recordFact,
  recordLaunch,
  TWO_JSON_ANSWER,
} from "../../src/conformance/protocol.ts";
import { scripted } from "./fake-acp-script.ts";
import { v2Agent } from "./fake-acp-v2.ts";

// An ACP agent, the way a third party would write one, following the conformance protocol
// (src/conformance/protocol.ts). It serves v1 here and v2 in fake-acp-v2.ts, chosen at initialize:
// the highest of `versions` (default [1, 2]) at or below the one asked, or -32022 when none is.
// What else it does is set by FAKE_ACP, a JSON object: `version` (what it answers initialize
// with, whatever was asked), `versions`, `caps` (its
// agentCapabilities, default resume and close), `meta` (its initialize `_meta`), `updates` (extra
// session/update objects each turn sends first), `replay` (updates a session/load replays),
// `refuse_config` (config ids session/set_config_option refuses with -32602), `auth_methods` (its initialize authMethods), `sessions` and `next_cursor` (what session/list
// answers; the cursor ends the list), `ignore_close` (never answer session/close), `script` (fake-acp-script.ts),
// `models` (answer session/new with the older `models` object), `auth_state` (what auth/status answers), `notices` (notifications of its own each turn sends, as written), `refuse` (a method to the error code it is answered with), `refuse_new` (an error code for
// session/new), `stop` (the stop reason a turn ends with), `requests` (requests of its own each
// turn sends the host before it answers). session/fork answers a new session, session/options one
// model option. It records every line it reads as a `stdin` fact, and with FAKE_ACP_SENT naming a
// file, appends every frame it writes there (the round trip's record of what the agent sent).

const env = process.env;
const modes = modesOf(env);
type Json = Readonly<Record<string, unknown>>;
const isJson = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const parsed: unknown = JSON.parse(env["FAKE_ACP"] ?? "{}");
const options: Json = isJson(parsed) ? parsed : {};
// The options this process's session holds: a value set is held until the process ends.
let configOptions: readonly Json[] | undefined;
const list = (value: unknown): readonly Json[] =>
  Array.isArray(value) ? value.filter(isJson) : [];

const scripting = scripted((frame) => emit(frame));
const runScript = (sessionId: string): Promise<void> =>
  scripting.run(list(options["script"]), sessionId);

const sent = env["FAKE_ACP_SENT"];
const emit = (frame: Json): void => {
  const line = `${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`;
  if (sent !== undefined) appendFileSync(sent, line);
  process.stdout.write(line);
};
const update = (sessionId: string, body: Json): void => {
  emit({ method: "session/update", params: { sessionId, update: body } });
};
const answer = (message: string): string => {
  if (modes.has("two_json")) return TWO_JSON_ANSWER;
  if (modes.has("bad_json")) return BAD_JSON_ANSWER;
  return `acp: ${message}`;
};

type Turn = {
  readonly sessionId: string;
  readonly steers: string[];
  readonly cancel: () => void;
  cancelled: boolean;
};
let active: Turn | undefined;
let launched = false;
let surface = "acp-v1";
const sessions = new Set<string>();
// A launch is recorded once its conversation starts: the session it resumes is what the host
// handed it, as FAP_SESSION is for a FAP agent.
const launch = (session?: string): void => {
  if (launched) return;
  launched = true;
  recordLaunch(
    session === undefined ? env : { ...env, FAP_SESSION: session },
    process.argv.slice(2),
    surface,
  );
  if (!modes.has("fail")) return;
  process.stderr.write(FAIL_TEXT);
  process.exit(3);
};

const textOf = (prompt: unknown): string =>
  list(prompt)
    .map((block) =>
      block["type"] === "text" && typeof block["text"] === "string"
        ? block["text"]
        : `[${String(block["type"])}]`,
    )
    .join("");

const prompt = async (id: unknown, sessionId: string, blocks: unknown): Promise<void> => {
  launch();
  const { promise, resolve } = Promise.withResolvers<void>();
  const turn: Turn = { sessionId, steers: [], cancel: resolve, cancelled: false };
  active = turn;
  for (const extra of list(options["updates"])) update(sessionId, extra);
  for (const said of list(options["notices"])) emit(said);
  for (const [at, asked] of list(options["requests"]).entries())
    emit({ id: `agent-${at}`, ...asked });
  await runScript(sessionId);
  await holdTurn(env, promise);
  active = undefined;
  if (turn.cancelled) {
    emit({ id, result: { stopReason: "cancelled" } });
    return;
  }
  const text = `${answer(textOf(blocks))}${turn.steers.map((steer) => ` steer: ${steer}`).join("")}`;
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  await holdReply(env);
  const usage = {
    inputTokens: KIT_USAGE.input_tokens,
    outputTokens: KIT_USAGE.output_tokens,
    totalTokens: KIT_USAGE.total_tokens,
  };
  const stopReason = typeof options["stop"] === "string" ? options["stop"] : "end_turn";
  emit({ id, result: { stopReason, usage } });
};

const served = Array.isArray(options["versions"])
  ? options["versions"].filter((each): each is number => typeof each === "number")
  : [1, 2];
const chosen = (asked: unknown): number | undefined => {
  if (typeof options["version"] === "number") return options["version"];
  const fits = served.filter((each) => typeof asked === "number" && each <= asked);
  return fits.length === 0 ? undefined : Math.max(...fits);
};
let v2: ReturnType<typeof v2Agent> | undefined;
// `stall` names a method the agent never answers the first time it is asked, across processes:
// it marks `<HARNESS_KIT_HOLD>.stalled` and leaves the request open, so the kit can cut a runner
// or close the thread there. Asked again by a later process, it answers.
const stalled = (method: string): boolean => {
  const hold = env["HARNESS_KIT_HOLD"];
  if (options["stall"] !== method || hold === undefined) return false;
  const marker = `${hold}.stalled`;
  if (existsSync(marker)) return false;
  writeFileSync(marker, String(process.pid));
  return true;
};
const kit = { env, modes, options, emit, update, launch, answer, textOf, list, runScript, stalled };

const capabilities = isJson(options["caps"])
  ? options["caps"]
  : { loadSession: true, sessionCapabilities: { resume: {}, close: {} } };

// `drop_image`: a file path. The first initialize (the host's probe) leaves it behind and grants
// what `caps` says; every later one, a runner's, no longer grants images.
const grantedNow = (): Json => {
  const marker = options["drop_image"];
  if (typeof marker !== "string") return capabilities;
  if (!existsSync(marker)) {
    writeFileSync(marker, "");
    return capabilities;
  }
  const granted = isJson(capabilities["promptCapabilities"])
    ? capabilities["promptCapabilities"]
    : {};
  return { ...capabilities, promptCapabilities: { ...granted, image: false } };
};

// A probe may initialize without the value. Only the process serving a request needs it.
const required = options["require_env"];
const credential = typeof required === "string" ? env[required] : undefined;

const initialize = (id: unknown, asked: unknown): void => {
  recordFact(env, { kind: "ready" });
  const version = chosen(asked);
  if (version === undefined) {
    const data = { requested: asked, supported: served };
    emit({ id, error: { code: -32022, message: "unsupported protocol version", data } });
    return;
  }
  v2 = version >= 2 ? v2Agent(kit) : undefined;
  surface = `acp-v${Math.min(version, 2)}`;
  if (v2 !== undefined) {
    v2.initialize(id);
    return;
  }
  emit({
    id,
    result: {
      protocolVersion: version,
      agentCapabilities: grantedNow(),
      agentInfo: { name: "fake-acp", version: "1.0.0" },
      authMethods: list(options["auth_methods"]),
      ...(typeof required === "string" ? { _meta: { hasEnv: credential !== undefined } } : {}),
      ...(isJson(options["meta"]) ? { _meta: options["meta"] } : {}),
    },
  });
};

const handle = (method: string, id: unknown, params: Json): void => {
  if (method !== "initialize" && typeof required === "string") {
    if (!credential || process.argv.some((arg) => arg.includes(credential))) {
      emit({ id, error: { code: -32603, message: "expected a value only in the environment" } });
      return;
    }
  }
  const refusal = isJson(options["refuse"]) ? options["refuse"][method] : undefined;
  if (typeof refusal === "number" && id !== undefined) {
    emit({ id, error: { code: refusal, message: credential ?? "refused" } });
    return;
  }
  const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
  if (method === "initialize") {
    initialize(id, params["protocolVersion"]);
    return;
  }
  if (v2 !== undefined) {
    v2.handle(method, id, params);
    return;
  }
  switch (method) {
    case "session/new": {
      launch();
      if (stalled(method)) return;
      if (typeof options["refuse_new"] === "number") {
        emit({ id, error: { code: options["refuse_new"], message: "refused" } });
        return;
      }
      const made = crypto.randomUUID();
      sessions.add(made);
      emit({
        id,
        result: {
          sessionId: made,
          ...(options["models"] === true
            ? { models: { availableModels: [], currentModelId: "m" } }
            : {}),
          ...(Array.isArray(options["config_options"])
            ? { configOptions: (configOptions ??= list(options["config_options"])) }
            : {}),
        },
      });
      return;
    }
    case "session/load":
      launch(sessionId);
      for (const replayed of list(options["replay"])) update(sessionId, replayed);
      sessions.add(sessionId);
      emit({ id, result: {} });
      return;
    case "session/resume":
      launch(sessionId);
      sessions.add(sessionId);
      emit({ id, result: {} });
      return;
    case "session/prompt":
      void prompt(id, sessionId, params["prompt"]);
      return;
    case "session/cancel":
      if (
        sessionId !== "" &&
        Array.isArray(options["cancel_children"]) &&
        options["cancel_children"].includes(sessionId) &&
        active !== undefined &&
        sessionId !== active.sessionId
      ) {
        update(active.sessionId, {
          sessionUpdate: "subagent_update",
          sessionId,
          state: { state: "cancelled" },
        });
      }
      if (active !== undefined && (sessionId === "" || sessionId === active.sessionId)) {
        active.cancelled = true;
        active.cancel();
      }
      return;
    case "_session/steering": {
      const applied = active !== undefined && !modes.has("ignore_steer");
      if (applied) active?.steers.push(textOf(params["prompt"]));
      emit(applied ? { id, result: {} } : { id, error: { code: -32000, message: "idle" } });
      return;
    }
    case "session/set_config_option":
      if (
        Array.isArray(options["refuse_config"]) &&
        options["refuse_config"].includes(params["configId"])
      )
        emit({ id, error: { code: -32602, message: "unknown config option" } });
      else {
        configOptions = (configOptions ?? list(options["config_options"])).map((option) =>
          option["id"] === params["configId"]
            ? { ...option, currentValue: params["value"] }
            : option,
        );
        emit({ id, result: { configOptions } });
      }
      return;
    case "session/list":
      emit({
        id,
        result: {
          sessions: list(options["sessions"]),
          ...(typeof options["next_cursor"] === "string" && params["cursor"] === undefined
            ? { nextCursor: options["next_cursor"] }
            : {}),
        },
      });
      return;
    case "session/fork": {
      const forked = crypto.randomUUID();
      sessions.add(forked);
      recordFact(env, { kind: "fork", source: sessionId, copy: forked });
      emit({ id, result: { sessionId: forked } });
      return;
    }
    case "session/options":
      emit({
        id,
        result: {
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "m-a",
              options: [
                { value: "m-a", name: "Model A" },
                { value: "m-b", name: "Model B" },
              ],
            },
          ],
        },
      });
      return;
    case "session/close":
      if (options["ignore_close"] !== true) emit({ id, result: {} });
      return;
    case "auth/status":
      emit({ id, result: { state: options["auth_state"] ?? "unknown" } });
      return;
    default:
      if (id !== undefined) emit({ id, result: {} });
  }
};

for await (const line of console) {
  if (line.trim() === "") continue;
  recordFact(env, { kind: "stdin", text: line });
  const frame: unknown = JSON.parse(line);
  if (scripting.heard(frame)) continue;
  if (!isJson(frame) || typeof frame["method"] !== "string") continue;
  handle(frame["method"], frame["id"], isJson(frame["params"]) ? frame["params"] : {});
}
