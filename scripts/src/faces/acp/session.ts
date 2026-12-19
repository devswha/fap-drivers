import { acp, isRecord, type AcpVersion, type Json, type ThreadEvent } from "../../../sdk.ts";
import type { Request } from "./asks.ts";
import { callOk, type FaceClient } from "./calls.ts";

// One session of the face, which is one thread: its events in vocabulary 2, followed for as long
// as the session is open, go to the editor as `session/update`, its requests to the editor's
// request handler, and each `turn_ended` settles the prompt that waits on it. v2 also reports
// state: the thread's own `state` events when it has them (an ACP agent's), and otherwise
// `running` before a turn's first event and `idle` with its stop reason at its end. A replay puts
// no request of the log to the editor; once it has caught up, only the requests still pending are.

/** How a turn ended, as the prompt that started it answers the editor. */
export type Ended = {
  readonly status: string;
  readonly error?: string;
  /** The agent's own stop reason, from the turn's last `state` event, when it gave one. */
  readonly stop_reason?: string;
};

export type SessionOutput = {
  readonly update: (update: Json) => void;
  readonly request: (event: Request) => void;
  readonly resolved: (request_id: string) => void;
  readonly warn: (message: string) => void;
};

export type Session = {
  readonly thread: string;
  readonly version: AcpVersion;
  /** Follows the thread from now on: the turns open now, then every later one. */
  readonly follow: () => void;
  /** Sends the thread's whole log as updates, its prompts included, then follows it. */
  readonly replay: (signal: AbortSignal) => Promise<void>;
  /** Settles once `turn` has ended, at once when it already has. */
  readonly ended: (turn: string) => Promise<Ended>;
  /** The turns this face started that have not ended. */
  readonly running: () => string[];
  readonly started: (turn: string) => void;
  readonly close: () => void;
};

const STOPS: Readonly<Record<string, string>> = { success: "end_turn", interrupted: "cancelled" };

/** The stop reason a turn's end gives the editor, the agent's own first. */
export const stopOf = (ended: Ended): string | undefined =>
  ended.stop_reason ?? STOPS[ended.status];

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

// A pending request as `thread_read` lists it, read back into the shape the editor is asked with.
const pendingOf = (value: Json): Request[] => {
  const listed = Array.isArray(value["requests"]) ? value["requests"].filter(isRecord) : [];
  return listed.flatMap((each) => {
    const request_id = text(each["request_id"]);
    const turn_id = text(each["turn_id"]);
    const request_kind = text(each["request_kind"]);
    if (request_id === undefined || turn_id === undefined || request_kind === undefined) return [];
    const {
      approval_kind,
      subject,
      options,
      schema,
      description,
      url,
      _meta: meta,
      digest,
      unshowable,
    } = each;
    return [
      {
        request_id,
        turn_id,
        request_kind,
        ...(typeof approval_kind === "string" ? { approval_kind } : {}),
        title: text(each["title"]) ?? "",
        ...(isRecord(subject) ? { subject } : {}),
        ...(Array.isArray(options) ? { options: options.filter(isRecord) } : {}),
        ...(isRecord(schema) ? { schema } : {}),
        ...(typeof description === "string" ? { description } : {}),
        ...(typeof url === "string" ? { url } : {}),
        ...(isRecord(meta) ? { _meta: meta } : {}),
        ...(typeof digest === "string" ? { digest } : {}),
        ...(isRecord(unshowable) &&
        typeof unshowable["path"] === "string" &&
        typeof unshowable["reason"] === "string"
          ? { unshowable: { path: unshowable["path"], reason: unshowable["reason"] } }
          : {}),
      },
    ];
  });
};

const turnNumber = (turn: string): number => Number.parseInt(turn.slice(1), 10);

const userTexts = async (client: FaceClient, thread: string): Promise<Map<string, string>> => {
  const texts = new Map<string, string>();
  let cursor: string | undefined;
  do {
    const read = await callOk(client, "thread_read", { thread, ...(cursor ? { cursor } : {}) });
    const items = Array.isArray(read["items"]) ? read["items"].filter(isRecord) : [];
    for (const item of items)
      if (item["role"] === "user" && typeof item["turn_id"] === "string")
        texts.set(item["turn_id"], `${texts.get(item["turn_id"]) ?? ""}${String(item["content"])}`);
    cursor = typeof read["next_cursor"] === "string" ? read["next_cursor"] : undefined;
  } while (cursor !== undefined);
  return texts;
};

export const openSession = (
  client: FaceClient,
  thread: string,
  version: AcpVersion,
  out: SessionOutput,
): Session => {
  const v2 = version === "v2";
  const unfolding = acp.newUnfolding(version);
  const finished = new Map<string, Ended>();
  const waiting = new Map<string, ((ended: Ended) => void)[]>();
  const states = new Map<string, Json>();
  const reported = new Set<string>();
  const mine = new Set<string>();
  const stop = new AbortController();
  let prompts = new Map<string, string>();
  let replaying = false;
  const asked = new Set<string>();
  let seq = 0;

  const state = (turn: string, update: Json): void => {
    reported.add(turn);
    out.update({ sessionUpdate: "state_update", ...update });
  };

  const end = (turn: string, status: string, error: string | undefined): void => {
    const last = states.get(turn);
    const stop_reason = typeof last?.["stop_reason"] === "string" ? last["stop_reason"] : undefined;
    const ended: Ended = {
      status,
      ...(error ? { error } : {}),
      ...(stop_reason ? { stop_reason } : {}),
    };
    finished.set(turn, ended);
    if (v2 && last?.["state"] !== "idle") {
      const reason = stopOf(ended);
      state(turn, {
        state: "idle",
        stopReason: reason ?? "error",
        ...(reason === undefined
          ? { error: { code: acp.ERRORS.internal_error, message: error ?? status } }
          : {}),
      });
    }
    for (const settle of waiting.get(turn) ?? []) settle(ended);
    waiting.delete(turn);
  };

  // A replayed prompt is told only when the log holds no user message of its own for that turn (an
  // ACP agent sends one), and on v2 a synthesized `running` only when the agent reports no state:
  // both wait for the turn's first event of the entity vocabulary to decide.
  const unsaid = new Map<string, string>();
  const tellPrompt = (turn: string): void => {
    const said = unsaid.get(turn);
    if (said === undefined) return;
    unsaid.delete(turn);
    out.update({
      sessionUpdate: "user_message_chunk",
      ...(v2 ? { messageId: turn } : {}),
      content: { type: "text", text: said },
    });
  };
  const userMessage = (event: ThreadEvent): boolean =>
    (event.kind === "message" || event.kind === "message_chunk") && event.role === "user";

  const take = (event: ThreadEvent): void => {
    if (event.kind === "idle") return;
    seq = Math.max(seq, event.seq);
    const turn = event.turn_id;
    if (!("v" in event)) {
      if (event.kind === "turn_ended") {
        tellPrompt(turn);
        end(turn, event.status, event.error);
        return;
      }
      const said = event.kind === "turn_started" ? prompts.get(turn) : undefined;
      if (said !== undefined) unsaid.set(turn, said);
      return;
    }
    if (userMessage(event)) unsaid.delete(turn);
    else tellPrompt(turn);
    if (event.kind === "request") {
      if (!replaying) ask(event);
      return;
    }
    if (event.kind === "request_resolved") {
      if (!replaying) out.resolved(event.request_id);
      return;
    }
    if (event.kind === "state") {
      states.set(turn, event);
      reported.add(turn);
    } else if (v2 && !reported.has(turn) && !userMessage(event)) state(turn, { state: "running" });
    for (const update of acp.unfoldEvent(event, turn, unfolding)) out.update(update);
  };

  // A request goes to the editor once, however many times the stream or a read shows it.
  const ask = (request: Request): void => {
    if (asked.has(request.request_id)) return;
    asked.add(request.request_id);
    out.request(request);
  };

  const events = (from: Json, until: AbortSignal = stop.signal): AsyncIterator<ThreadEvent> =>
    client.events({ thread, vocabulary: 2, ...from, signal: until })[Symbol.asyncIterator]();

  const stream = async (reading: AsyncIterator<ThreadEvent>): Promise<void> => {
    try {
      for (let next = await reading.next(); next.done !== true; next = await reading.next())
        take(next.value);
    } catch (error) {
      if (stop.signal.aborted) return;
      const message = `following ${thread} stopped: ${String(error)}`;
      out.warn(message);
      // A prompt waiting on a turn this session can no longer see is answered, not left waiting.
      for (const [turn, settles] of waiting) {
        for (const settle of settles) settle({ status: "error", error: message });
        waiting.delete(turn);
      }
    }
  };

  return {
    thread,
    version,
    follow: () => void stream(events(seq === 0 ? {} : { from_seq: seq + 1 })),
    // The replay is the turns that had ended when the load came. A thread with a turn open then is
    // followed live from that turn's start, which the live stream yields first; an idle one is
    // replayed until no runner holds it.
    // The replay ends with the request that asked for it: a load the editor withdrew, or whose
    // connection ended, holds nothing open.
    replay: async (signal) => {
      const wanted = AbortSignal.any([stop.signal, signal]);
      prompts = await userTexts(client, thread);
      const view = await callOk(client, "thread_read", { thread, max_bytes: 1 });
      const status = isRecord(view["thread"]) ? view["thread"]["status"] : undefined;
      replaying = true;
      // The turn open now is the first event a stream of the open turns yields; one that goes idle
      // first had none left open by then.
      const probe = status === "running" ? events({ until_idle: true }, wanted) : undefined;
      const first = await probe?.next();
      void probe?.return?.();
      const open = first === undefined || first.done === true ? undefined : first.value;
      if (open !== undefined && open.kind !== "idle") {
        const boundary = turnNumber(open.turn_id);
        const past = events({ replay: true }, wanted);
        for (let next = await past.next(); next.done !== true; next = await past.next()) {
          if (next.value.kind === "idle" || turnNumber(next.value.turn_id) >= boundary) break;
          take(next.value);
        }
        void past.return?.();
        prompts = new Map();
        replaying = false;
        if (wanted.aborted) return;
        void stream(events({ from_turn: open.turn_id }));
      } else {
        const past = events({ replay: true, until_idle: true }, wanted);
        for (let next = await past.next(); next.done !== true; next = await past.next()) {
          if (next.value.kind === "idle") break;
          take(next.value);
        }
        prompts = new Map();
        replaying = false;
        if (wanted.aborted) return;
        void stream(events({ from_seq: seq + 1 }));
      }
      const read = await callOk(client, "thread_read", { thread, max_bytes: 1 });
      for (const request of pendingOf(read)) ask(request);
    },
    ended: (turn) => {
      const known = finished.get(turn);
      if (known !== undefined) return Promise.resolve(known);
      return new Promise((settle) => waiting.set(turn, [...(waiting.get(turn) ?? []), settle]));
    },
    running: () => [...mine].filter((turn) => !finished.has(turn)),
    started: (turn) => {
      mine.add(turn);
    },
    close: () => stop.abort(),
  };
};
