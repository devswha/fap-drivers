import { acp, isRecord, type Json } from "../../../sdk.ts";
import { callOk, notOffered, offers, textParam } from "./calls.ts";
import { ready, sessionOf, type Face } from "./face.ts";
import { stopOf, type Ended } from "./session.ts";

// What an editor does in a session (plan 5.8): a prompt is thread_send with the editor's blocks
// in FAP's names, answered on v1 once the turn ends with its stop reason and on v2 at once with
// the user message's id (the turn's); cancel interrupts. Modes and config options, sign-in and
// cancelling one tool call or terminal are the calls of plan 5.7, answered -32601 by a host that
// does not offer them yet.

const until = (signal: AbortSignal): Promise<never> =>
  new Promise((_resolve, reject) => {
    if (signal.aborted) reject(new Error("The prompt was withdrawn."));
    signal.addEventListener("abort", () => reject(new Error("The prompt was withdrawn.")), {
      once: true,
    });
  });

export const prompt = async (face: Face, params: Json, signal: AbortSignal): Promise<Json> => {
  const { editor } = ready(face);
  const session = sessionOf(face, params);
  const blocks = Array.isArray(params["prompt"]) ? params["prompt"] : [];
  const key = params["idempotencyKey"];
  const sent = await callOk(face.client, "thread_send", {
    thread: session.thread,
    content: blocks.filter(isRecord).map(acp.blockToFap),
    ...(typeof key === "string" ? { idempotency_key: key } : {}),
  });
  const turn = sent["turn_id"];
  if (typeof turn !== "string")
    throw new acp.RpcRefusal(
      acp.ERRORS.internal_error,
      "The message was not queued as a turn.",
      sent,
    );
  session.started(turn);
  if (editor.version === "v2") return { messageId: turn };
  const ended: Ended = await Promise.race([session.ended(turn), until(signal)]);
  const stopReason = stopOf(ended);
  if (stopReason !== undefined) return { stopReason };
  throw new acp.RpcRefusal(
    acp.ERRORS.internal_error,
    ended.error ?? `The turn ended ${ended.status}.`,
    {
      status: ended.status,
    },
  );
};

export const cancel = async (face: Face, params: Json): Promise<void> => {
  const session = sessionOf(face, params);
  const interrupted = await face.client.call("thread_interrupt", { thread: session.thread });
  if (interrupted.kind === "error")
    face.warn(`cancel ${session.thread}: ${interrupted.error.message}`);
};

const offered = (method: string, op: string): void => {
  if (!offers(op)) throw notOffered(method);
};

const configured = async (face: Face, params: Json, config_id: string, value: unknown) => {
  const session = sessionOf(face, params);
  return callOk(face.client, "thread_config_set", { thread: session.thread, config_id, value });
};

export const setConfigOption = async (face: Face, params: Json): Promise<Json> => {
  offered("session/set_config_option", "thread_config_set");
  const value = params["value"];
  if (value === null) {
    throw new acp.RpcRefusal(acp.ERRORS.invalid_params, "value must be a string or boolean.");
  }
  const set = await configured(face, params, textParam(params, "configId"), value);
  const options = Array.isArray(set["options"]) ? set["options"] : [];
  return { configOptions: options.map(acp.toAcp) };
};

export const setMode = async (face: Face, params: Json): Promise<Json> => {
  offered("session/set_mode", "thread_config_set");
  await configured(face, params, "mode", textParam(params, "modeId"));
  return {};
};

export const login = async (face: Face, params: Json, method: string): Promise<Json> => {
  offered(method, "account_login");
  const { options } = ready(face);
  const method_id = params["methodId"];
  await callOk(face.client, "account_login", {
    harness: options.harness,
    ...(typeof method_id === "string" ? { method_id } : {}),
  });
  return {};
};

export const logout = async (face: Face, method: string): Promise<Json> => {
  offered(method, "account_logout");
  await callOk(face.client, "account_logout", { harness: ready(face).options.harness });
  return {};
};

export const cancelEntity = async (
  face: Face,
  params: Json,
  field: "toolCallId" | "terminalId",
): Promise<Json> => {
  offered(field === "toolCallId" ? "tool_call/cancel" : "terminal/cancel", "entity_cancel");
  const session = sessionOf(face, params);
  const id = textParam(params, field);
  await callOk(face.client, "entity_cancel", {
    thread: session.thread,
    entity: field === "toolCallId" ? "tool_call" : "terminal",
    entity_id: id,
  });
  return {};
};
