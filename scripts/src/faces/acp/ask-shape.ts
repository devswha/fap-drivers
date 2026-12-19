import { acp, isRecord, type AcpVersion, type Json } from "../../../sdk.ts";

/** A pending request as a `request` event or `thread_read`'s `requests` carries it. */
export type Request = {
  readonly request_id: string;
  readonly turn_id: string;
  readonly request_kind: string;
  readonly approval_kind?: string;
  readonly title: string;
  readonly description?: string;
  readonly subject?: Json;
  readonly options?: readonly Json[];
  readonly schema?: Json;
  readonly url?: string;
  readonly _meta?: Json;
  readonly digest?: string;
  readonly unshowable?: { readonly path: string; readonly reason: string };
};

/** A request that cannot be shown on the editor's version; it is declined. */
export class Unaskable extends Error {
  readonly reason: string;
  constructor(path: string, reason = `${path} has no valid shape`) {
    super(path);
    this.reason = reason;
  }
}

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

const commandOf = (subject: Json): string => {
  const command = subject["command"];
  if (typeof command !== "string" || command.trim() === "") throw new Unaskable("subject.command");
  return command;
};

const codeSpan = (text: string): string => {
  const fence = "`".repeat(Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)) + 1);
  const pad = /^[ `]|[` ]$/.test(text) && /[^ ]/.test(text) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
};

const labelledLine = (label: string, said: string, at: string, preEscaped = false): string => {
  const safe = preEscaped && acp.isShowable(said) ? said : acp.escapedText(said);
  const line = `${label}: ${codeSpan(safe)}`;
  if (line.length > acp.REQUEST_TEXT_MAX)
    throw new Unaskable(
      at,
      `too large to show: ${at} is ${line.length} characters in Markdown span, over REQUEST_TEXT_MAX (${acp.REQUEST_TEXT_MAX})`,
    );
  return line;
};

const commandCall = (request: Request, preEscaped = false): Json => {
  const subject = request.subject ?? {};
  const command = commandOf(subject);
  const cwd = subject["cwd"];
  const folder = typeof cwd === "string" && cwd !== "" ? cwd : undefined;
  const text = (said: string): Json => ({ type: "content", content: { type: "text", text: said } });
  return {
    toolCallId: request.request_id,
    title: command,
    kind: "execute",
    content: [
      ...(folder === undefined
        ? []
        : [text(labelledLine("Folder", folder, "subject.cwd", preEscaped))]),
      text(labelledLine("Agent's title", request.title, "title")),
      ...(request.description === undefined
        ? []
        : [text(labelledLine("Agent's description", request.description, "description"))]),
    ],
    ...(folder === undefined ? {} : { locations: [{ path: folder }] }),
    rawInput: { command, ...(folder === undefined ? {} : { cwd: folder }) },
  };
};

const toolCallOf = (request: Request, preEscaped = false): Json => {
  const subject = isRecord(request.subject) ? request.subject : {};
  if (subject["type"] === "command") return commandCall(request, preEscaped);
  const call = subject["tool_call"];
  return isRecord(call)
    ? acpObject(call)
    : { toolCallId: request.request_id, title: request.title };
};

export const permission = (
  session: string,
  version: AcpVersion,
  request: Request,
  preEscaped = false,
): Json => {
  const subject = request.subject;
  if (subject?.["type"] === "command") commandOf(subject);
  if (version === "v2")
    return {
      sessionId: session,
      title: request.title,
      ...(request.description === undefined ? {} : { description: request.description }),
      ...(subject === undefined ? {} : { subject: acpObject(subject) }),
      options: optionsOf(request),
      ...metaOf(request),
    };
  const type = subject?.["type"];
  if (type !== undefined && (typeof type !== "string" || !acp.isShowable(type)))
    throw new Unaskable("subject.type");
  if (type === "command")
    return {
      sessionId: session,
      toolCall: commandCall(request, preEscaped),
      options: optionsOf(request),
      ...metaOf(request),
    };
  if (type !== undefined && type !== "tool_call") throw new Unaskable("subject.type");
  return {
    sessionId: session,
    toolCall: toolCallOf(request, preEscaped),
    options: optionsOf(request),
    ...metaOf(request),
  };
};

export const elicitation = (session: string, request: Request): Json => {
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

/** The tool call ids an editor's card for `request` can carry. */
export const cardIds = (request: Request): readonly string[] => {
  if (request.request_kind !== "permission") return [];
  const call = request.subject?.["tool_call"];
  const own = isRecord(call) ? call["tool_call_id"] : undefined;
  return typeof own === "string" && own !== request.request_id
    ? [request.request_id, own]
    : [request.request_id];
};

/** The answer that declines `request`, or undefined when it offers no way to decline. */
export const declineOf = (request: Request): Json | undefined => {
  if (request.request_kind === "elicitation") return { answer: { action: "decline" } };
  const options = request.options ?? [];
  const kind = (option: Json): string => {
    const said = option["option_kind"];
    return typeof said === "string" && acp.isShowable(said) ? said : "";
  };
  const chosen =
    options.find((option) => kind(option) === "reject_once") ??
    options.find((option) => kind(option).startsWith("reject"));
  const id = chosen?.["option_id"];
  return typeof id === "string" ? { option_id: id } : undefined;
};
