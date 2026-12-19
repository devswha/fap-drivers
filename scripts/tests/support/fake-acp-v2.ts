import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import {
  holdReply,
  holdTurn,
  KIT_USAGE,
  recordFact,
  type Mode,
} from "../../src/conformance/protocol.ts";

// The v2 half of the ACP stand-in (fake-acp.ts picks it at initialize). v2 has no client file or
// terminal methods, no session/load and no session/set_mode. A prompt's reply only accepts it and
// names the user message; the turn is reported by state_update, `running` then `idle` with the stop
// reason. A prompt resent with its idempotency key is answered once, a prompt sent while a turn runs
// steers it, and session/cancel ends the turn `cancelled`.

type Json = Readonly<Record<string, unknown>>;
const isJsonObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type Kit = {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly modes: ReadonlySet<Mode>;
  readonly options: Json;
  readonly emit: (frame: Json) => void;
  readonly update: (sessionId: string, body: Json) => void;
  readonly launch: (session?: string) => void;
  readonly answer: (message: string) => string;
  readonly textOf: (prompt: unknown) => string;
  readonly list: (value: unknown) => readonly Json[];
  readonly runScript: (sessionId: string) => Promise<void>;
  /** True the first time `method` is the `stall` option's, across processes; see fake-acp.ts. */
  readonly stalled: (method: string) => boolean;
};

type Turn = {
  readonly sessionId: string;
  readonly steers: string[];
  readonly cancel: () => void;
  cancelled: boolean;
};

const MODEL_OPTIONS = [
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
];

const ABSENT = ["session/load", "session/set_mode", "authenticate", "logout"];
const DEFAULT_CAPS = { session: { resume: {}, close: {} } };

const usage = {
  inputTokens: KIT_USAGE.input_tokens,
  outputTokens: KIT_USAGE.output_tokens,
  totalTokens: KIT_USAGE.total_tokens,
};

export const v2Agent = (kit: Kit) => {
  const { emit, update, options } = kit;
  let active: Turn | undefined;
  const accepted = new Map<string, Json>();
  // Each session's last state outlives this process, as a real agent's saved session does, so a
  // child started after a dead runner's answers session/status for a turn this one ran.
  const record = kit.env["HARNESS_KIT_RECORD"];
  const saved = record === undefined ? undefined : `${record}.acp-sessions.json`;
  const recall = (): Record<string, Json> =>
    saved !== undefined && existsSync(saved) ? JSON.parse(readFileSync(saved, "utf8")) : {};
  const remember = (sessionId: string, snapshot: Json): void => {
    if (saved === undefined) return;
    const entry = { ...snapshot, pid: process.pid };
    // Written whole and renamed into place: an earlier agent of the session may still be writing
    // its last state while the next one reads it, and a torn read would end that one.
    const draft = `${saved}.${process.pid}`;
    writeFileSync(draft, JSON.stringify({ ...recall(), [sessionId]: entry }));
    renameSync(draft, saved);
  };
  // What the session's state is now: a turn this process does not run is not running, whatever an
  // earlier process saved, and an agent that went down in the middle of one reports no stop reason.
  const current = (sessionId: string): Json | undefined => {
    const entry = recall()[sessionId];
    if (entry === undefined) return undefined;
    const { pid, ...snapshot } = entry;
    const stale = pid !== process.pid && snapshot["state"] !== "idle";
    return stale ? { state: "idle" } : snapshot;
  };
  const held = new Set<string>();
  const { stalled } = kit;
  // The options this process's sessions hold: a value set is held until the process ends, as v1's.
  let configOptions: readonly Json[] | undefined;
  const heldOptions = (): readonly Json[] =>
    (configOptions ??= kit.list(options["config_options"]));
  const state = (sessionId: string, body: Json) => {
    remember(sessionId, body);
    update(sessionId, { sessionUpdate: "state_update", ...body });
  };

  const prompt = async (id: unknown, sessionId: string, params: Json): Promise<void> => {
    const key = typeof params["idempotencyKey"] === "string" ? params["idempotencyKey"] : undefined;
    const earlier = key === undefined ? undefined : accepted.get(key);
    if (earlier !== undefined) {
      emit({ id, result: earlier });
      return;
    }
    const result = { messageId: crypto.randomUUID() };
    // An agent that declines to steer refuses a prompt sent while its turn runs.
    if (active !== undefined && kit.modes.has("ignore_steer")) {
      emit({ id, error: { code: -32000, message: "a turn is running" } });
      return;
    }
    if (key !== undefined) accepted.set(key, result);
    emit({ id, result });
    if (active !== undefined) {
      active.steers.push(kit.textOf(params["prompt"]));
      return;
    }
    kit.launch();
    update(sessionId, {
      sessionUpdate: "user_message",
      messageId: result.messageId,
      content: kit.list(params["prompt"]),
    });
    const { promise, resolve } = Promise.withResolvers<void>();
    const turn: Turn = { sessionId, steers: [], cancel: resolve, cancelled: false };
    active = turn;
    state(sessionId, { state: "running" });
    for (const extra of kit.list(options["updates"])) update(sessionId, extra);
    for (const said of kit.list(options["notices"])) emit(said);
    for (const [at, asked] of kit.list(options["requests"]).entries())
      emit({ id: `agent-${at}`, ...asked });
    await kit.runScript(sessionId);
    await holdTurn(kit.env, promise);
    active = undefined;
    if (turn.cancelled) {
      state(sessionId, { state: "idle", stopReason: "cancelled" });
      return;
    }
    const steers = turn.steers.map((steer) => ` steer: ${steer}`).join("");
    const text = `${kit.answer(kit.textOf(params["prompt"]))}${steers}`;
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      messageId: crypto.randomUUID(),
      content: { type: "text", text },
    });
    // The turn is done at the agent before its idle state is sent: `hold_reply` holds only that.
    const stopReason = typeof options["stop"] === "string" ? options["stop"] : "end_turn";
    const done = { state: "idle", stopReason, usage };
    remember(sessionId, done);
    await holdReply(kit.env);
    state(sessionId, done);
  };

  // `drop_image`: as on v1, the first initialize (the host's probe) leaves the marker file and
  // grants what `caps` says; every later one, a runner's, no longer grants images.
  const granted = (): Json => {
    const caps = options["caps"];
    const given = isJsonObject(caps) ? caps : DEFAULT_CAPS;
    const marker = options["drop_image"];
    if (typeof marker !== "string") return given;
    if (!existsSync(marker)) {
      writeFileSync(marker, "");
      return given;
    }
    const session = isJsonObject(given["session"]) ? given["session"] : {};
    const blocks = isJsonObject(session["prompt"]) ? session["prompt"] : {};
    const { image: _image, ...kept } = blocks;
    return { ...given, session: { ...session, prompt: kept } };
  };

  const initialize = (id: unknown): void => {
    emit({
      id,
      result: {
        protocolVersion: 2,
        info: { name: "fake-acp", version: "1.0.0" },
        capabilities: granted(),
        authMethods: kit.list(options["auth_methods"]),
        ...(typeof options["meta"] === "object" && options["meta"] !== null
          ? { _meta: options["meta"] }
          : {}),
      },
    });
  };

  const handle = (method: string, id: unknown, params: Json): void => {
    const sessionId = typeof params["sessionId"] === "string" ? params["sessionId"] : "";
    if (ABSENT.includes(method)) {
      emit({ id, error: { code: -32601, message: `${method} is not a v2 method` } });
      return;
    }
    switch (method) {
      case "session/new": {
        kit.launch();
        if (stalled(method)) return;
        const made = crypto.randomUUID();
        held.add(made);
        remember(made, { state: "idle" });
        emit({
          id,
          result: {
            sessionId: made,
            ...(Array.isArray(options["config_options"]) ? { configOptions: heldOptions() } : {}),
          },
        });
        return;
      }
      case "session/fork": {
        const forked = crypto.randomUUID();
        held.add(forked);
        remember(forked, { state: "idle" });
        recordFact(kit.env, { kind: "fork", source: sessionId, copy: forked });
        emit({ id, result: { sessionId: forked } });
        return;
      }
      case "session/options":
        emit({
          id,
          result: { configOptions: kit.list(options["model_options"] ?? MODEL_OPTIONS) },
        });
        return;
      case "session/list":
        emit({
          id,
          result: {
            sessions: kit.list(options["sessions"]),
            ...(typeof options["next_cursor"] === "string" && params["cursor"] === undefined
              ? { nextCursor: options["next_cursor"] }
              : {}),
          },
        });
        return;
      case "session/status": {
        const snapshot = current(sessionId);
        const status = held.has(sessionId) ? "open" : "saved";
        emit(
          snapshot === undefined
            ? { id, error: { code: -32002, message: "unknown session", data: { sessionId } } }
            : { id, result: { status, state: snapshot } },
        );
        return;
      }
      case "session/resume": {
        kit.launch(sessionId);
        held.add(sessionId);
        // Resume sends a current-state snapshot before its reply, as the schema asks; resumed from
        // the start it replays the history and ends the replay.
        const from = params["replayFrom"];
        if (typeof from === "object" && from !== null) {
          for (const old of kit.list(options["replay"])) update(sessionId, old);
          update(sessionId, { sessionUpdate: "replay_complete" });
        }
        state(sessionId, current(sessionId) ?? { state: "idle" });
        if (stalled(method)) return;
        emit({ id, result: {} });
        return;
      }
      case "session/prompt":
        void prompt(id, sessionId, params);
        return;
      // The pinned v2 schema types every value: `id` for a select value, `boolean` for a boolean.
      case "session/set_config_option": {
        if (
          Array.isArray(options["refuse_config"]) &&
          options["refuse_config"].includes(params["configId"])
        ) {
          emit({
            id,
            error: { code: -32602, message: `config ${String(params["configId"])} refused` },
          });
          return;
        }
        const value = params["value"];
        const typed =
          (params["type"] === "id" && typeof value === "string") ||
          (params["type"] === "boolean" && typeof value === "boolean");
        if (!typed) {
          emit({
            id,
            error: { code: -32602, message: "Invalid params", data: { type: params["type"] } },
          });
          return;
        }
        configOptions = heldOptions().map((option) =>
          option["id"] === params["configId"] ? { ...option, currentValue: value } : option,
        );
        emit({ id, result: { configOptions } });
        return;
      }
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
      case "auth/status":
        emit({ id, result: { state: options["auth_state"] ?? "unknown" } });
        return;
      default:
        if (id !== undefined) emit({ id, result: {} });
    }
  };

  return { initialize, handle };
};
