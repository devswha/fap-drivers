import { acp, type AcpConnection, type HarnessRow, type Json, type Preset } from "../../../sdk.ts";
import { ask } from "./asks.ts";
import { textParam, type FaceClient } from "./calls.ts";
import type { Editor, surfaceOf } from "./negotiate.ts";
import { openSession, type Session } from "./session.ts";

// What one connection of the face holds: the editor it negotiated with, the harness it serves,
// the sessions open on it (a session id is a thread id) and the requests it has put to the editor.

export type FaceOptions = {
  readonly harness: string;
  readonly surface?: string;
  readonly preset?: Preset;
  /** Leave the turns this face started running when the editor goes. */
  readonly keep_running?: boolean;
  /** Sessions per `session/list` page. */
  readonly page_size?: number;
};

export type Face = {
  readonly client: FaceClient;
  readonly options: FaceOptions;
  readonly warn: (message: string) => void;
  readonly connection: AcpConnection;
  readonly sessions: Map<string, Session>;
  readonly asks: Map<string, AbortController>;
  editor?: Editor;
  row?: HarnessRow;
  surface?: ReturnType<typeof surfaceOf>;
};

export type Ready = Face & { readonly editor: Editor; readonly row: HarnessRow };

export const ready = (face: Face): Ready => {
  const { editor, row } = face;
  if (editor === undefined || row === undefined)
    throw new acp.RpcRefusal(acp.ERRORS.invalid_request, "Send initialize first.");
  return { ...face, editor, row };
};

/** The session a request names, which must be open on this connection. */
export const sessionOf = (face: Face, params: Json): Session => {
  const thread = textParam(params, "sessionId");
  const session = face.sessions.get(thread);
  if (session !== undefined) return session;
  throw new acp.RpcRefusal(acp.ERRORS.invalid_params, `Session ${thread} is not open here.`);
};

/** Opens `thread` as a session of this connection, or answers the one already open. */
export const openOn = (face: Ready, thread: string): { session: Session; fresh: boolean } => {
  const open = face.sessions.get(thread);
  if (open !== undefined) return { session: open, fresh: false };
  const asking = {
    connection: face.connection,
    client: face.client,
    version: face.editor.version,
    editor: face.editor.capabilities,
    warn: face.warn,
  };
  const session = openSession(face.client, thread, face.editor.version, {
    update: (update) => face.connection.notify("session/update", { sessionId: thread, update }),
    request: (event) => {
      const withdraw = new AbortController();
      face.asks.set(event.request_id, withdraw);
      void ask(asking, thread, event, withdraw.signal).finally(() =>
        face.asks.delete(event.request_id),
      );
    },
    resolved: (request_id) => face.asks.get(request_id)?.abort(),
    warn: face.warn,
  });
  face.sessions.set(thread, session);
  return { session, fresh: true };
};
