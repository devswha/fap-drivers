import { acp, isRecord, type AcpConnection, type AcpVersion, type Json } from "../../../sdk.ts";
import type { FaceClient } from "./calls.ts";

// A request a thread's harness waits on, put to the editor (plan 5.6, 5.8): a permission request
// as `session/request_permission`, an elicitation as `elicitation/create`, in the shapes P6 raises
// them with (the agent's tool call whole in `subject.tool_call`, each option as
// { option_id, name, option_kind }), and the editor's reply as `request_answer`. A thread the face
// created waits for that answer with no preset behind it, so a request is never left unanswered:
// what the editor does not answer, answers `cancelled`, or answers in a way the host refuses (an
// allow over the host's preset ceiling) is declined the way plan 5.4 declines, by the request's
// `reject_once` option, then any reject option, and with neither its turn is interrupted. An
// elicitation's decline is `decline`, and an editor that declared no elicitation for its mode is
// not asked at all.

/** A pending request as a `request` event or `thread_read`'s `requests` carries it. */
export type Request = {
  readonly request_id: string;
  readonly turn_id: string;
  readonly request_kind: string;
  readonly title: string;
  readonly description?: string;
  readonly subject?: Json;
  readonly options?: readonly Json[];
  readonly schema?: Json;
  readonly url?: string;
  readonly _meta?: Json;
};

export type Asking = {
  readonly connection: AcpConnection;
  readonly client: FaceClient;
  readonly version: AcpVersion;
  /** The client capabilities the editor declared at `initialize`. */
  readonly editor: Json;
  readonly warn: (message: string) => void;
};

const metaOf = (value: Json): Json => (isRecord(value["_meta"]) ? { _meta: value["_meta"] } : {});

const optionsOf = (request: Request): Json[] =>
  (request.options ?? []).filter(isRecord).map((option) => ({
    optionId: option["option_id"],
    name: option["name"],
    kind: option["option_kind"],
    ...metaOf(option),
  }));

const acpObject = (value: unknown): Json => {
  const converted = acp.toAcp(value);
  return isRecord(converted) ? converted : {};
};

const permission = (session: string, version: AcpVersion, request: Request): Json => {
  const subject = request.subject;
  if (version === "v2")
    return {
      sessionId: session,
      title: request.title,
      ...(request.description === undefined ? {} : { description: request.description }),
      ...(subject === undefined ? {} : { subject: acpObject(subject) }),
      options: optionsOf(request),
      ...metaOf(request),
    };
  const call = subject?.["tool_call"];
  return {
    sessionId: session,
    toolCall: isRecord(call)
      ? acpObject(call)
      : { toolCallId: request.request_id, title: request.title },
    options: optionsOf(request),
    ...metaOf(request),
  };
};

const elicitation = (session: string, request: Request): Json => {
  const subject = request.subject ?? {};
  const tool = subject["tool_call_id"];
  return {
    sessionId: session,
    message: request.title,
    ...(request.url === undefined
      ? { mode: "form", requestedSchema: request.schema ?? { type: "object" } }
      : {
          mode: "url",
          url: request.url,
          elicitationId: subject["elicitation_id"] ?? request.request_id,
        }),
    ...(typeof tool === "string" ? { toolCallId: tool } : {}),
    ...metaOf(request),
  };
};

const declared = (editor: Json, mode: string): boolean => {
  const elicit = editor["elicitation"];
  return isRecord(elicit) && isRecord(elicit[mode]);
};

/** The answer that declines `request`, or undefined when it offers no way to decline. */
export const declineOf = (request: Request): Json | undefined => {
  if (request.request_kind === "elicitation") return { answer: { action: "decline" } };
  const options = request.options ?? [];
  const kind = (option: Json): string =>
    typeof option["option_kind"] === "string" ? option["option_kind"] : "";
  const chosen =
    options.find((option) => kind(option) === "reject_once") ??
    options.find((option) => kind(option).startsWith("reject"));
  return typeof chosen?.["option_id"] === "string" ? { option_id: chosen["option_id"] } : undefined;
};

// The editor's reply as an answer; a dismissal, or a reply the host cannot read, is no answer.
const answerOf = (elicit: boolean, reply: Json | undefined): Json | undefined => {
  if (reply === undefined) return undefined;
  if (elicit) {
    const action = reply["action"];
    if (action !== "accept" && action !== "decline" && action !== "cancel") return undefined;
    return {
      answer: { action, ...(reply["content"] === undefined ? {} : { content: reply["content"] }) },
    };
  }
  const outcome = isRecord(reply["outcome"]) ? reply["outcome"] : {};
  return outcome["outcome"] === "selected" && typeof outcome["optionId"] === "string"
    ? { option_id: outcome["optionId"] }
    : undefined;
};

const askEditor = async (
  asking: Asking,
  session: string,
  request: Request,
  signal: AbortSignal,
): Promise<Json | undefined> => {
  const elicit = request.request_kind === "elicitation";
  if (elicit && !declared(asking.editor, request.url === undefined ? "form" : "url"))
    return undefined;
  const method = elicit ? "elicitation/create" : "session/request_permission";
  const params = elicit
    ? elicitation(session, request)
    : permission(session, asking.version, request);
  const reply = await asking.connection.request(method, params, signal).catch((error: unknown) => {
    if (!signal.aborted) asking.warn(`the editor did not answer ${method}: ${String(error)}`);
    return undefined;
  });
  return answerOf(elicit, reply);
};

/**
 * Puts one request to the editor and answers the thread with its reply, unless `signal` withdraws
 * it first (another caller answered). An answer the host refuses is followed by the decline, and a
 * request that cannot be declined ends its turn.
 */
export const ask = async (
  asking: Asking,
  session: string,
  request: Request,
  signal: AbortSignal,
): Promise<void> => {
  const given = await askEditor(asking, session, request, signal);
  if (signal.aborted) return;
  const decline = declineOf(request);
  for (const answer of [given, decline]) {
    if (answer === undefined || signal.aborted) continue;
    const answered = await asking.client.call("request_answer", {
      thread: session,
      request_id: request.request_id,
      ...answer,
    });
    if (answered.kind === "ok" || answered.error.code === "already_answered") return;
    asking.warn(`request ${request.request_id}: ${answered.error.message}`);
  }
  if (signal.aborted) return;
  const interrupted = await asking.client.call("thread_interrupt", {
    thread: session,
    turn_id: request.turn_id,
  });
  if (interrupted.kind === "error")
    asking.warn(`request ${request.request_id} left unanswered: ${interrupted.error.message}`);
};
