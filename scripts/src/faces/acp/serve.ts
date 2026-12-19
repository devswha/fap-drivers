import { acp, isRecord, type HarnessRow, type Json } from "../../../sdk.ts";
import { callOk, type FaceClient } from "./calls.ts";
import type { Face, FaceOptions } from "./face.ts";
import { initializeAnswer, negotiate, surfaceOf } from "./negotiate.ts";
import {
  closeSession,
  deleteSession,
  listSessions,
  loadSession,
  newSession,
  resumeSession,
} from "./sessions.ts";
import { cancel, cancelEntity, login, logout, prompt, setConfigOption, setMode } from "./turns.ts";

// The ACP agent face (plan 5.8): one editor's connection, served over the SDK's client of one
// machine. Every method but `initialize` needs it first. When the editor goes, the turns this face
// started are interrupted (left running with `keep_running`), the threads stay idle and
// resumable, and every request the face put to the editor is withdrawn.

export type { FaceOptions } from "./face.ts";

export type FaceIo = {
  readonly frames: AsyncIterable<Json>;
  readonly write: (frame: Json) => void;
  readonly warn?: (message: string) => void;
  /** Ends the connection as the end of its input does: the editor's stop signal. */
  readonly stop?: AbortSignal;
};

type Method = (face: Face, params: Json, signal: AbortSignal) => Promise<Json>;

const METHODS: Readonly<Record<string, Method>> = {
  "session/new": newSession,
  "session/load": (face, params, signal) => {
    if (face.editor?.version === "v2") throw notServed("session/load");
    return loadSession(face, params, signal);
  },
  "session/resume": resumeSession,
  "session/list": listSessions,
  "session/close": closeSession,
  "session/delete": deleteSession,
  "session/prompt": prompt,
  "session/set_config_option": setConfigOption,
  "session/set_mode": (face, params) => {
    if (face.editor?.version === "v2") throw notServed("session/set_mode");
    return setMode(face, params);
  },
  authenticate: (face, params) => login(face, params, "authenticate"),
  "auth/login": (face, params) => login(face, params, "auth/login"),
  logout: (face) => logout(face, "logout"),
  "auth/logout": (face) => logout(face, "auth/logout"),
  "tool_call/cancel": (face, params) => cancelEntity(face, params, "toolCallId"),
  "terminal/cancel": (face, params) => cancelEntity(face, params, "terminalId"),
};

const notServed = (method: string) =>
  new acp.RpcRefusal(acp.ERRORS.method_not_found, `${method} is not served.`);

const initialize = async (face: Face, params: Json): Promise<Json> => {
  const editor = negotiate(params);
  const listed = await callOk(face.client, "harnesses", {});
  const rows = Array.isArray(listed["harnesses"]) ? listed["harnesses"] : [];
  const row = rows.find(
    (each): each is HarnessRow => isRecord(each) && each["id"] === face.options.harness,
  );
  if (row === undefined)
    throw new acp.RpcRefusal(
      acp.ERRORS.invalid_params,
      `This machine has no harness ${face.options.harness}.`,
    );
  face.editor = editor;
  face.row = row;
  face.surface = surfaceOf(row, face.options.surface);
  return initializeAnswer(editor.version, row, face.surface);
};

// A turn the face started is stopped whatever state it is in: a running one is interrupted, a
// queued one withdrawn, and one that started while it was being withdrawn is interrupted after all.
const stopTurn = async (face: Face, thread: string, turn_id: string): Promise<void> => {
  const interrupt = () => face.client.call("thread_interrupt", { thread, turn_id });
  const interrupted = await interrupt();
  if (interrupted.kind === "error") {
    face.warn(`interrupting ${thread}: ${interrupted.error.message}`);
    return;
  }
  const stopped: Json = Object.fromEntries(Object.entries(interrupted));
  if (stopped["interrupted"] === true) return;
  const retracted = await face.client.call("thread_retract", { thread, turn_id });
  if (retracted.kind === "error") {
    face.warn(`withdrawing ${turn_id} of ${thread}: ${retracted.error.message}`);
    return;
  }
  const withdrawn: Json = Object.fromEntries(Object.entries(retracted));
  if (withdrawn["retracted"] === true) return;
  const again = await interrupt();
  if (again.kind === "error") face.warn(`interrupting ${thread}: ${again.error.message}`);
};

const goodbye = async (face: Face): Promise<void> => {
  for (const entry of face.asks.values()) {
    entry.release();
    entry.withdraw.abort();
  }
  await Promise.all(
    [...face.sessions.values()].map(async (session) => {
      session.close();
      if (face.options.keep_running === true) return;
      for (const turn of session.running()) await stopTurn(face, session.thread, turn);
    }),
  );
};

/** Serves one editor over `io` until its input ends, then lets its sessions go. */
export const serveFace = async (
  client: FaceClient,
  options: FaceOptions,
  io: FaceIo,
): Promise<void> => {
  const warn = io.warn ?? ((message: string) => console.error(`acp face: ${message}`));
  const face: Face = {
    client,
    options,
    warn,
    sessions: new Map(),
    asks: new Map(),
    connection: acp.openConnection({
      frames: io.frames,
      write: io.write,
      ...(io.stop === undefined ? {} : { stop: io.stop }),
      serve: (method, params, signal) => {
        if (method === "initialize") return initialize(face, params);
        const handler = Object.hasOwn(METHODS, method) ? METHODS[method] : undefined;
        if (handler === undefined) return Promise.reject(notServed(method));
        return handler(face, params, signal);
      },
      notified: (method, params) => {
        if (method === "session/cancel")
          void cancel(face, params).catch((error: unknown) => warn(String(error)));
      },
    }),
  };
  await face.connection.closed;
  await goodbye(face);
};
