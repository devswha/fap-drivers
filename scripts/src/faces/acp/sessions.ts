import { acp, isRecord, isThreadId, type Json } from "../../../sdk.ts";
import { callOk, offers, textParam } from "./calls.ts";
import { openOn, ready, type Face, type Ready } from "./face.ts";

// The session methods of the face (plan 5.8): `session/new` creates a thread that waits for the
// editor to answer its requests; load and resume open an existing thread of the harness, a load
// (and a v2 resume from the start) replaying its log first; list pages the harness's threads in a
// folder; close interrupts and lets the thread go, which stays idle and resumable; delete closes it.

const PAGE = 50;

const modesOf = (face: Ready, preset: unknown): Json =>
  face.editor.version === "v1"
    ? {
        modes: {
          currentModeId: preset,
          availableModes: (face.surface?.capabilities ?? face.row.capabilities).presets.map(
            (id) => ({ id, name: id }),
          ),
        },
      }
    : {};

// What the face cannot pass on yet (plan section 8: P6 brings both) is refused, never dropped.
const unserved = (params: Json): void => {
  for (const field of ["mcpServers", "systemPrompt"]) {
    const given = params[field];
    const empty =
      given === undefined || given === null || (Array.isArray(given) && given.length === 0);
    if (!empty)
      throw new acp.RpcRefusal(
        acp.ERRORS.invalid_params,
        `${field} is not served by this face yet.`,
      );
  }
};

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((each) => typeof each === "string") : [];

export const newSession = async (face: Face, params: Json): Promise<Json> => {
  const on = ready(face);
  unserved(params);
  const { options, editor } = on;
  const dirs = strings(params["additionalDirectories"]);
  const created = await callOk(face.client, "thread_create", {
    harness: options.harness,
    ...(options.surface === undefined ? {} : { surface: options.surface }),
    cwd: textParam(params, "cwd"),
    ...(dirs.length === 0 ? {} : { add_dirs: dirs }),
    ...(options.preset === undefined ? {} : { permission_preset: options.preset }),
    requests: "wait",
    ...(offers("thread_create", "client")
      ? { client: { ...editor.info, capabilities: editor.capabilities } }
      : {}),
  });
  const view = isRecord(created["thread"]) ? created["thread"] : {};
  const thread = String(view["thread"]);
  openOn(on, thread).session.follow();
  return { sessionId: thread, ...modesOf(on, view["permission_preset"]) };
};

// A thread of this face's harness, as thread_read shows it; any other is not found here.
// A session id is a bare thread id, checked before the host is asked anything: a name, a prefix or
// a `<device>/` address would make the host look for that thread, or reach another machine.
const viewOf = async (face: Ready, thread: string): Promise<Json> => {
  if (!isThreadId(thread))
    throw new acp.RpcRefusal(acp.ERRORS.invalid_params, `${thread} is not a session id.`);
  const read = await callOk(face.client, "thread_read", { thread, max_bytes: 1 });
  const view = isRecord(read["thread"]) ? read["thread"] : {};
  if (view["thread"] !== thread)
    throw new acp.RpcRefusal(acp.ERRORS.invalid_params, `${thread} is not a session id.`);
  if (view["harness"] === face.options.harness) return view;
  throw new acp.RpcRefusal(
    acp.ERRORS.resource_not_found,
    `No session ${thread} of ${face.options.harness}.`,
  );
};

export const loadSession = async (face: Face, params: Json, signal: AbortSignal): Promise<Json> => {
  const on = ready(face);
  unserved(params);
  const thread = textParam(params, "sessionId");
  const view = await viewOf(on, thread);
  const { session, fresh } = openOn(on, thread);
  if (fresh) await session.replay(signal);
  return modesOf(on, view["permission_preset"]);
};

export const resumeSession = async (
  face: Face,
  params: Json,
  signal: AbortSignal,
): Promise<Json> => {
  const on = ready(face);
  unserved(params);
  const thread = textParam(params, "sessionId");
  const view = await viewOf(on, thread);
  const { session, fresh } = openOn(on, thread);
  const from = params["replayFrom"];
  const replay = on.editor.version === "v2" && isRecord(from) && from["type"] === "start";
  if (fresh && replay) {
    await session.replay(signal);
    face.connection.notify("session/update", {
      sessionId: thread,
      update: { sessionUpdate: "replay_complete" },
    });
  } else if (fresh) session.follow();
  if (on.editor.version === "v1") return modesOf(on, view["permission_preset"]);
  face.connection.notify("session/update", {
    sessionId: thread,
    update: {
      sessionUpdate: "state_update",
      state: view["status"] === "running" ? "running" : "idle",
    },
  });
  return {};
};

export const listSessions = async (face: Face, params: Json): Promise<Json> => {
  const { options } = ready(face);
  const listed = await callOk(face.client, "thread_list", {});
  const cwd = typeof params["cwd"] === "string" ? params["cwd"] : undefined;
  const rows = (Array.isArray(listed["threads"]) ? listed["threads"] : [])
    .filter(isRecord)
    .filter(
      (row) => row["harness"] === options.harness && (cwd === undefined || row["cwd"] === cwd),
    )
    .toSorted((a, b) => String(b["updated_at"]).localeCompare(String(a["updated_at"])));
  const at = typeof params["cursor"] === "string" ? Number.parseInt(params["cursor"], 10) || 0 : 0;
  const size = options.page_size ?? PAGE;
  const page = rows.slice(at, at + size);
  return {
    sessions: page.map((row) => ({
      sessionId: row["thread"],
      cwd: row["cwd"],
      title: row["name"],
      updatedAt: row["updated_at"],
    })),
    ...(at + size < rows.length ? { nextCursor: String(at + size) } : {}),
  };
};

export const closeSession = async (face: Face, params: Json): Promise<Json> => {
  const on = ready(face);
  const thread = textParam(params, "sessionId");
  const view = await viewOf(on, thread);
  if (view["status"] === "running") await callOk(face.client, "thread_interrupt", { thread });
  face.sessions.get(thread)?.close();
  face.sessions.delete(thread);
  return {};
};

// A delete archives the thread and deletes the agent's own session behind it, where the harness
// can (session_delete); a harness that cannot keeps it, and the thread is still archived.
export const deleteSession = async (face: Face, params: Json): Promise<Json> => {
  const on = ready(face);
  const thread = textParam(params, "sessionId");
  const view = await viewOf(on, thread);
  await closeSession(face, params);
  await callOk(face.client, "thread_close", { thread });
  const session_id = view["session_id"];
  if (typeof session_id !== "string" || !offers("session_delete")) return {};
  const deleted = await face.client.call("session_delete", {
    harness: on.options.harness,
    session_id,
  });
  if (deleted.kind === "error" && deleted.error.code !== "unsupported")
    face.warn(`deleting ${thread}'s agent session: ${deleted.error.message}`);
  return {};
};
