import { asText, isRecord, type Json } from "../../core/disk/files.ts";
import type { ThreadContext } from "../../driver-kit/contract.ts";
import type { PresetMap } from "../../driver-kit/fap-spec.ts";
import { StartRefused, type Ask, type Notify } from "../../driver-kit/specs.ts";
import { readAgent, type AcpVersion } from "./capabilities.ts";
import { applyConfig, configProblem, optionsOf, type Applied, type Refused } from "./config.ts";
import { ACP_ERRORS, AcpError, call, cancelRequest, notification } from "./jsonrpc.ts";
import type { Initialized } from "./negotiate.ts";
import { checkedOpening } from "./opening.ts";

// A runner's session: new without one, else resumed (`session/resume` when the agent advertises
// it, `session/load` when it sets `loadSession`), else a fresh one each runner. Updates a load
// replays arrive before its reply, while no turn listens, so none becomes this turn's event. Then
// the thread's preset, model and level are applied through what the agent offers, and on close
// the session is closed when the agent advertises `close`.

/** What the wire knows of one session for its whole child. */
export type Session = {
  readonly id: string;
  readonly granted: Readonly<Record<string, boolean>>;
  readonly steering: boolean;
  /** The agent's modes from new or load, to report a mode change as the `mode` option. */
  readonly modes?: readonly Json[];
  /** The agent's whole current set of config options, as its answer and its updates gave it. */
  readonly options: { current: readonly Json[] };
  /** Whether the options have reached the log yet: once, at the session's first turn. */
  readonly told: { done: boolean };
  /** The thread's config values the agent refused when the session opened. */
  readonly refused: readonly Refused[];
  /** The session's cumulative cost in USD as last reported; a resumed one's as its ref kept it. */
  readonly cost: { usd: number | undefined };
};

const opening = async (
  ask: Ask,
  thread: ThreadContext,
  granted: Readonly<Record<string, boolean>>,
  version: AcpVersion,
): Promise<{ readonly id: string; readonly answer: Json; readonly fresh: boolean }> => {
  const sessionId = thread.session?.id;
  const where = await checkedOpening(thread, granted, version);
  // v2 resumes an adopted session from its start, so the agent replays its history.
  if (sessionId !== undefined && thread.adopt === true && version === "v2")
    return {
      id: sessionId,
      answer: await lostSession(sessionId, true, () =>
        call(ask, "session/resume", { sessionId, ...where, replayFrom: { type: "start" } }),
      ),
      fresh: false,
    };
  // An adopted session is loaded, so the agent replays its history; resume replays nothing.
  if (sessionId !== undefined && thread.adopt === true && granted["sessions.load"] === true)
    return {
      id: sessionId,
      answer: await lostSession(sessionId, true, () =>
        call(ask, "session/load", { sessionId, ...where }),
      ),
      fresh: false,
    };
  if (sessionId !== undefined && granted["resume"] === true) {
    // v2 resumes always, and without `replayFrom`: nothing of the history is replayed.
    const method = granted["sessions.resume"] === true ? "session/resume" : "session/load";
    const answer = await lostSession(sessionId, thread.adopted === true, () =>
      call(ask, method, { sessionId, ...where }),
    );
    return { id: sessionId, answer, fresh: false };
  }
  const answer = await call(ask, "session/new", where);
  const id = asText(answer["sessionId"]);
  if (id === undefined) throw new Error("session/new answered no sessionId");
  return { id, answer, fresh: true };
};

/** What a caller does about a thread whose session the agent no longer has. */
export const SESSION_LOST_NEXT =
  "Send again: the next turn opens a new session and is handed the thread's context and skills again, without the earlier conversation.";
const ADOPTED_LOST_NEXT =
  "The adopted session is gone from the agent and is never replaced unasked: create a new thread, or adopt another session.";

// An agent that answers a resume or a load with resource_not_found (-32002) no longer has the
// session: the turn ends session_lost, the thread forgets it, and the next turn opens a new one
// with its context again (code-yeongyu/fap-drivers#9). A sign-in (-32000) and every other error stay what they are.
const lostSession = async (sessionId: string, adopted: boolean, open: () => Promise<Json>) => {
  try {
    return await open();
  } catch (error) {
    if (error instanceof AcpError && error.code === ACP_ERRORS.resource_not_found)
      throw new StartRefused(
        "session_lost",
        `the agent no longer has session ${sessionId}: ${error.message}`,
        adopted ? ADOPTED_LOST_NEXT : SESSION_LOST_NEXT,
      );
    throw error;
  }
};

/** What a caller does about a turn the agent ended for want of a sign-in. */
export const SIGN_IN = "Call account_login({ harness }) on that machine, then send again.";

// An agent that wants a sign-in answers -32000: the turn ends `auth_required`, saying what to do.
const signedIn = async <T>(open: () => Promise<T>): Promise<T> => {
  try {
    return await open();
  } catch (error) {
    if (error instanceof AcpError && error.code === ACP_ERRORS.auth_required)
      throw new StartRefused("auth_required", "the agent needs a sign-in", SIGN_IN);
    throw error;
  }
};

/** The text of a turn the agent refused for want of a sign-in. */
export const AUTH_REQUIRED = "the agent needs a sign-in";

const modesOf = (answer: Json): readonly Json[] | undefined => {
  const modes = answer["modes"];
  const available = isRecord(modes) ? modes["availableModes"] : undefined;
  return Array.isArray(available) ? available.filter(isRecord) : undefined;
};

const optionWith = (answer: Json, test: (option: Json) => boolean): string | undefined => {
  const options = answer["configOptions"];
  const found = Array.isArray(options) ? options.filter(isRecord).find(test) : undefined;
  return found === undefined ? undefined : asText(found["id"]);
};

// The values an option of category `model` takes, and the ids the older `models` object lists.
const modelValues = (answer: Json): { readonly option?: string; readonly values: string[] } => {
  const options = Array.isArray(answer["configOptions"])
    ? answer["configOptions"].filter(isRecord)
    : [];
  const found = options.find((each) => each["category"] === "model");
  const values = Array.isArray(found?.["options"])
    ? found["options"].filter(isRecord).flatMap((each) => {
        const value = asText(each["value"]);
        return value === undefined ? [] : [value];
      })
    : [];
  const id = found === undefined ? undefined : asText(found["id"]);
  return id === undefined ? { values } : { option: id, values };
};

const legacyModels = (answer: Json, version: AcpVersion): string[] | undefined => {
  const models = answer["models"];
  if (version !== "v1" || !isRecord(models)) return undefined;
  const listed = Array.isArray(models["availableModels"]) ? models["availableModels"] : [];
  return listed.filter(isRecord).flatMap((each) => {
    const id = asText(each["modelId"]);
    return id === undefined ? [] : [id];
  });
};

// The option of category `model` when it lists the model; else the older `models` object when it
// lists it (session/set_model, v1 only); a model neither lists ends the start with both lists.
// An agent that names no values (an option with no list, or neither shape) is handed the model.
const chooseModel = async (
  answer: Json,
  model: string,
  version: AcpVersion,
  set: (configId: string, value: string) => Promise<Json>,
  ask: Ask,
  sessionId: string,
): Promise<void> => {
  const option = modelValues(answer);
  const legacy = legacyModels(answer, version);
  if (
    option.option !== undefined &&
    (option.values.length === 0 || option.values.includes(model))
  ) {
    await set(option.option, model);
    return;
  }
  if (legacy !== undefined && (legacy.length === 0 || legacy.includes(model))) {
    await call(ask, "session/set_model", { sessionId, modelId: model });
    return;
  }
  if (option.option === undefined && legacy === undefined) return;
  const offered = [...option.values, ...(legacy ?? [])];
  throw new StartRefused(
    "model_not_found",
    `the agent does not offer model ${model}; it offers ${offered.join(", ")}`,
  );
};

/** What a caller does about a preset whose value the agent does not offer. */
const MODE_NOT_FOUND =
  "Update the agent's ACP adapter to a version that offers it, or create the thread with another permission_preset.";

// A preset maps to the agent's own mode or option values. Each is checked against what the agent
// listed before anything is sent: an adapter that renamed its modes must not leave the thread in
// a mode nobody chose, or end it with the agent's raw error (code-yeongyu/fap-drivers#7). An option or the modes the agent
// does not list at all are sent as written, as before.
const checkPreset = (
  answer: Json,
  map: PresetMap | undefined,
  preset: string,
  version: AcpVersion,
): void => {
  const offered = optionsOf(answer);
  const listsOptions = Array.isArray(answer["configOptions"]);
  const values: readonly (readonly [string, string | boolean])[] = [
    ...Object.entries(map?.config ?? {}),
    ...(map?.mode !== undefined && version === "v1" ? [["mode", map.mode] as const] : []),
  ];
  for (const [id, value] of values) {
    const listed = offered.some((option) => option["id"] === id);
    if (!listed && (id === "mode" || !listsOptions)) continue;
    const problem = configProblem(offered, id, value);
    if (problem !== undefined)
      throw new StartRefused(
        "mode_not_found",
        `the preset ${preset} maps ${id} to ${String(value)}, which the agent does not offer: ${problem}`,
        MODE_NOT_FOUND,
      );
  }
};

// The preset map's config values and mode, then the model and level: an option of category
// `model` or `thought_level` when the agent has one, else its older `models` object.
const configure = async (
  ask: Ask,
  sessionId: string,
  answer: Json,
  thread: ThreadContext,
  map: PresetMap | undefined,
  version: AcpVersion,
): Promise<Applied> => {
  // A boolean is typed on both versions; a select value is typed `id` on v2 and left as v1's default.
  const set = (configId: string, value: string | boolean) =>
    call(ask, "session/set_config_option", {
      sessionId,
      configId,
      ...(typeof value === "boolean"
        ? { type: "boolean" }
        : version === "v2"
          ? { type: "id" }
          : {}),
      value,
    });
  checkPreset(answer, map, thread.preset, version);
  for (const [configId, value] of Object.entries(map?.config ?? {})) await set(configId, value);
  // v2 has no modes: they are config options there.
  if (map?.mode !== undefined && version === "v1")
    await call(ask, "session/set_mode", { sessionId, modeId: map.mode });
  if (thread.model !== "default")
    await chooseModel(answer, thread.model, version, set, ask, sessionId);
  if (thread.reasoning !== undefined) {
    const option = optionWith(answer, (each) => each["category"] === "thought_level");
    // An answer that lists options and none for the level cannot take it: the turn says so.
    if (option === undefined && Array.isArray(answer["configOptions"]))
      throw new StartRefused(
        "reasoning_unsupported",
        `the agent offers no thought_level option for reasoning level ${thread.reasoning}`,
      );
    await set(option ?? "thought_level", thread.reasoning);
  }
  return applyConfig(ask, sessionId, answer, thread.config, version);
};

export const openSession = async (
  ask: Ask,
  thread: ThreadContext,
  initialized: Initialized,
  map: PresetMap | undefined,
  version: AcpVersion,
): Promise<Session> => {
  const granted = grantedBy(version, initialized.agent_capabilities);
  const { id, answer, fresh } = await signedIn(() => opening(ask, thread, granted, version));
  const applied = await configure(ask, id, answer, thread, map, version);
  const modes = modesOf(answer);
  return {
    id,
    granted,
    steering: initialized.steering,
    ...(modes === undefined ? {} : { modes }),
    options: { current: applied.options ?? optionsOf(answer) },
    told: { done: false },
    refused: applied.refused,
    cost: { usd: fresh ? 0 : thread.session?.cost_usd },
  };
};

/** What an agent's capabilities grant; v2 requires resume and close of every agent. */
export const grantedBy = (version: AcpVersion, agent: Json): Readonly<Record<string, boolean>> => {
  const read = readAgent(version, agent);
  // An adopted session is loaded when the agent can load: its history is replayed.
  const load = agent["loadSession"] === true;
  if (version === "v2")
    return { ...read, resume: true, close: true, "sessions.resume": true, "sessions.load": load };
  const sessions = agent["sessionCapabilities"];
  return {
    ...read,
    "sessions.resume": isRecord(sessions) && isRecord(sessions["resume"]),
    "sessions.load": load,
  };
};

/** Withdraws the host's requests still waiting, then closes the session when the agent can. */
export const closeSession = async (
  ask: Ask,
  notify: Notify,
  session: Session | undefined,
  pending: readonly string[],
): Promise<void> => {
  for (const id of pending) notify(cancelRequest(id));
  if (session === undefined || session.granted["close"] !== true) return;
  try {
    await call(ask, "session/close", { sessionId: session.id });
  } catch (error) {
    if (!(error instanceof AcpError)) throw error;
  }
};

export const cancelSession = (session: string | undefined) =>
  notification("session/cancel", { sessionId: session ?? "" });
