import { acp, type AcpConnection, type HarnessRow, type Json, type Preset } from "../../../sdk.ts";
import { shownUpdate } from "./shown.ts";
import { ask, cardIds } from "./asks.ts";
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

export type PendingAsk = {
  readonly thread: string;
  readonly withdraw: AbortController;
  readonly release: () => void;
};

export type Face = {
  readonly client: FaceClient;
  readonly options: FaceOptions;
  readonly warn: (message: string) => void;
  readonly connection: AcpConnection;
  readonly sessions: Map<string, Session>;
  readonly asks: Map<string, PendingAsk>;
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
    preEscaped: true,
  };
  // The tool call ids of the cards waiting for the person's answer, each counted once per request.
  // An update to one of them would redraw the card the person is about to approve (Zed merges it
  // in), so it is dropped, with a line naming only the id, until that request resolves (sisyphuslabs/omo-harness-skill#257).
  const held = new Map<string, number>();
  const hold = (ids: readonly string[], by: number): void => {
    for (const id of ids) {
      const count = (held.get(id) ?? 0) + by;
      if (count > 0) held.set(id, count);
      else held.delete(id);
    }
  };
  const redraws = (update: Json): string | undefined => {
    const id = update["toolCallId"];
    const kind = update["sessionUpdate"];
    return (kind === "tool_call" || kind === "tool_call_update") &&
      typeof id === "string" &&
      held.has(id)
      ? id
      : undefined;
  };
  const session = openSession(face.client, thread, face.editor.version, {
    update: (update) => {
      const card = redraws(update);
      if (card !== undefined) {
        face.warn(
          `an update to tool call ${acp.escapedText(card)} was dropped: its approval is pending`,
        );
        return;
      }
      face.connection.notify("session/update", { sessionId: thread, update: shownUpdate(update) });
    },
    request: (event) => {
      const withdraw = new AbortController();
      const cards = cardIds(event);
      hold(cards, 1);
      let freed = false;
      const release = (): void => {
        if (freed) return;
        freed = true;
        hold(cards, -1);
        face.asks.delete(event.request_id);
      };
      face.asks.set(event.request_id, { thread, withdraw, release });
      void ask(asking, thread, event, withdraw.signal).then(
        (outcome) => {
          if (outcome !== "answered") release();
        },
        () => release(),
      );
    },
    resolved: (request_id) => {
      const entry = face.asks.get(request_id);
      if (entry === undefined) return;
      entry.release();
      entry.withdraw.abort();
    },
    warn: face.warn,
  });
  const managed: Session = {
    ...session,
    close: () => {
      for (const [id, entry] of face.asks) {
        if (entry.thread !== thread) continue;
        entry.release();
        entry.withdraw.abort();
        face.asks.delete(id);
      }
      session.close();
    },
  };
  face.sessions.set(thread, managed);
  return { session: managed, fresh: true };
};
