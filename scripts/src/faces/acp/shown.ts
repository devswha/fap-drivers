import { acp, isRecord, type Json } from "../../../sdk.ts";

const {
  DEPTH_MAX,
  DISCRIMINATORS,
  ID_MAX,
  META_MAX,
  OPEN_FIELDS,
  REQUEST_MAX,
  RUN_MAX,
  URL_MAX,
  escapedText,
  httpUrl,
  isShowable,
  requestText,
  strippedText,
} = acp;

export { DEPTH_MAX, ID_MAX, META_MAX, REQUEST_MAX, RUN_MAX, URL_MAX };

// Everything the face puts to an editor in a request is shown to a person, and nearly all of it is
// the agent's, so the whole request passes one walk here, at the hand-off. Each key is cleaned
// first, and the rules below are chosen by the cleaned path, so no hidden character can turn one
// key into another; a key that cleaning would change refuses the request (so two keys can never
// clean to one).
// - What will run (a command and its folder, a tool call's raw input, everything in a diff on
//   either version, a location's path) is escaped, never cut: one over RUN_MAX refuses the request, since a person
//   cannot approve what they cannot see.
// - An id the editor's reply must echo, and the elicitation's url, must already have their shape
//   (a string of 1 to ID_MAX characters, or an http(s) url of up to URL_MAX characters without
//   credentials, with nothing hidden): else the request is refused.
// - Any other string is stripped of what a terminal or an editor would act on and cut at the limit.
// - `_meta` stays structured, its strings cleaned like any other, unless its JSON is over
//   META_MAX: then it is left out, and the caller is told its path.
// A request nested deeper than DEPTH_MAX, or larger than REQUEST_MAX as a whole, is refused.
// A refused request is not put to the editor; the face declines it.

const ID_PATH =
  /^(sessionId|toolCallId|elicitationId|options\[\d+\]\.optionId|(subject\.)?toolCall\.toolCallId)$/;
const RUN_PATH =
  /^((subject\.)?toolCall\.rawInput([.[].*)?|subject\.(command|cwd)|(subject\.)?toolCall\.locations\[\d+\]\.path)$/;
// A diff anywhere in a tool call, on either version: everything in it is written or names what is
// written, so all of it runs, whatever fields the version gives a diff. Its type is read only after
// the walk checked it is clean (a discriminator), so the decision is made on what the editor sees.
const TOOL_CALL = /^(subject\.)?toolCall\./;
const TOOL_CALL_AT = /^(subject\.)?toolCall$/;
// The agent's own data, passed on but never decided on: inside a field whose value the pinned
// schemas leave open (a tool's raw input and output, `_meta`, and the like), derived like the
// discriminators (wire/acp/names.ts).
const isOwnData = (at: string): boolean => at.split(/[.[]/).some((part) => OPEN_FIELDS.has(part));
const isDiff = (at: string, value: unknown): boolean =>
  TOOL_CALL.test(at) && isRecord(value) && value["type"] === "diff";

export type Shown =
  | { readonly params: Json; readonly dropped: readonly string[] }
  | { readonly refused: string; readonly reason: string };

class Unshowable extends Error {
  readonly reason: string;
  constructor(path: string, reason: string) {
    super(path);
    this.reason = reason;
  }
}

const pathOf = (at: string, name: string): string => (at === "" ? name : `${at}.${name}`);

/** `params` as the face may put it to an editor, or the path that keeps it from being asked. */
export const shownRequest = (
  params: Json,
  options: { readonly preEscaped?: boolean } = {},
): Shown => {
  const dropped: string[] = [];
  const invalid = (path: string) => new Unshowable(path, `${path} has no valid shape`);
  const shown = (value: unknown, at: string, depth: number, within = false): unknown => {
    if (depth > DEPTH_MAX) {
      const path = at === "" ? "request" : at;
      throw new Unshowable(path, `too deep to show: ${path} exceeds DEPTH_MAX (${DEPTH_MAX})`);
    }
    // Every value the walk or a reader decides by (a discriminator) must already be clean, but only
    // where it is a field of the protocol: inside the agent's own data nothing reads it to decide.
    if (isRecord(value) && !isOwnData(at))
      for (const [name, inner] of Object.entries(value))
        if (
          DISCRIMINATORS.has(name) &&
          typeof inner === "string" &&
          (inner === "" || !isShowable(inner))
        )
          throw invalid(pathOf(at, name));
    const runs = within || RUN_PATH.test(at) || isDiff(at, value);
    if (!isOwnData(at) && ID_PATH.test(at)) {
      if (typeof value !== "string" || value === "" || value.length > ID_MAX || !isShowable(value))
        throw invalid(at);
      return value;
    }
    if (at === "url") {
      if (typeof value !== "string" || !httpUrl(value)) throw invalid(at);
      return value;
    }
    if (typeof value === "string") {
      if (!runs) return requestText(value) ?? "";
      const escaped = options.preEscaped === true && isShowable(value) ? value : escapedText(value);
      if (escaped.length > RUN_MAX)
        throw new Unshowable(
          at,
          `too large to show: ${at} is ${escaped.length} characters escaped, over RUN_MAX (${RUN_MAX})`,
        );
      return escaped;
    }
    if (Array.isArray(value))
      return value.map((item, index) => shown(item, `${at}[${index}]`, depth + 1, runs));
    if (!isRecord(value)) return value;
    const kept = new Map<string, unknown>();
    const executes = TOOL_CALL_AT.test(at) && value["kind"] === "execute";
    for (const [name, inner] of Object.entries(value)) {
      const clean = runs
        ? options.preEscaped === true && isShowable(name)
          ? name
          : escapedText(name)
        : (requestText(name) ?? "");
      const path = pathOf(at, clean);
      // A key that cleaning would change hides something and declines the request. A key of what
      // runs is escaped instead, visibly, and escaping keeps distinct keys distinct.
      if (!runs && clean !== name) throw invalid(path);
      if (clean === "_meta" && JSON.stringify(inner).length > META_MAX) {
        dropped.push(path);
        continue;
      }
      // An execute tool call's title is its command (an editor draws it as one): what runs.
      const command = executes && clean === "title";
      kept.set(clean, shown(inner, path, depth + 1, runs || command));
    }
    return Object.fromEntries(kept);
  };
  try {
    const walked = shown(params, "", 0);
    const result = isRecord(walked) ? walked : {};
    const size = JSON.stringify(result).length;
    if (size > REQUEST_MAX)
      return {
        refused: "request",
        reason: `too large to show: request is ${size} characters, over REQUEST_MAX (${REQUEST_MAX})`,
      };
    return { params: result, dropped };
  } catch (error) {
    if (error instanceof Unshowable) return { refused: error.message, reason: error.reason };
    throw error;
  }
};

// An update goes to the editor under the same rules, with three differences, since the stream must
// go on and an update is never refused: an id or a link without its shape is escaped instead, the
// same way every time, so the updates of one tool call still match; a key that cleaning would
// change is escaped, visibly; an object whose discriminator (a type, a kind) is not clean is escaped
// whole, so no decision is made on a value the editor would see differently; and a message's text is
// stripped but never cut, since long content must arrive whole. What runs (a tool call's raw input,
// a diff anywhere, a location's path, a child session's folders) is escaped and never cut. Past
// DEPTH_MAX a value is left out.
const UPDATE_RUN =
  /^(rawInput([.[].*)?|locations\[\d+\]\.path|cwd|additionalDirectories(\[\d+\])?)$/;
const UPDATE_IDS = new Set(["toolCallId", "messageId", "sessionId", "terminalId"]);
const BODY = /^(content\.text|content\[\d+\]\.content\.text|entries\[\d+\]\.content)$/;

const shapedLink = (value: string): string => {
  if (httpUrl(value) || (URL.canParse(value) && isShowable(value) && value === value.trim()))
    return value;
  return escapedText(value);
};

/** The sanitized warning `session/update` notice sent when a request cannot be put to an editor. */
export const declinedNotice = (title: string, reason: string): Json =>
  shownUpdate({
    sessionUpdate: "notice",
    severity: "warning",
    title: `Declined request: ${requestText(title) ?? "a request"}`,
    description: reason,
  });

/** A `session/update` as the face may send it to an editor; an oversized `_meta` is left out. */
export const shownUpdate = (update: Json): Json => {
  const shown = (
    value: unknown,
    at: string,
    depth: number,
    within: boolean,
    diffed: boolean,
  ): unknown => {
    if (depth > DEPTH_MAX) return null;
    // An update cannot be declined, so an object whose discriminator is not clean takes the strict
    // rule: all of it escaped, visibly. A diff, found anywhere, is decided on a clean type only.
    const unclean =
      isRecord(value) &&
      Object.entries(value).some(
        ([name, inner]) =>
          DISCRIMINATORS.has(name) &&
          typeof inner === "string" &&
          (inner === "" || !isShowable(inner)),
      );
    const diff = isRecord(value) && value["type"] === "diff";
    const runs = within || UPDATE_RUN.test(at) || diff || unclean;
    // Inside a diff a line break is the diff's own structure, unless a discriminator is not clean.
    const inDiff = (diffed || diff) && !unclean;
    const key = at.slice(at.lastIndexOf(".") + 1);
    if (typeof value === "string") {
      if (runs) return inDiff && DIFF_TEXT.has(key) ? diffLines(value) : escapedText(value);
      if (UPDATE_IDS.has(key))
        return value !== "" && value.length <= ID_MAX && isShowable(value)
          ? value
          : escapedText(value);
      if (key === "uri" || key === "url") return shapedLink(value);
      if (BODY.test(at)) return strippedText(value);
      return requestText(value) ?? "";
    }
    if (Array.isArray(value))
      return value.map((item, index) => shown(item, `${at}[${index}]`, depth + 1, runs, inDiff));
    if (!isRecord(value)) return value;
    const kept = new Map<string, unknown>();
    for (const [name, inner] of Object.entries(value)) {
      const stripped = requestText(name) ?? "";
      const clean = runs || stripped !== name ? escapedText(name) : name;
      if (clean === "_meta" && JSON.stringify(inner).length > META_MAX) continue;
      kept.set(clean, shown(inner, pathOf(at, clean), depth + 1, runs, inDiff));
    }
    return Object.fromEntries(kept);
  };
  const walked = shown(update, "", 0, false, false);
  const result = isRecord(walked) ? walked : {};
  const title = update["title"];
  return runsTitle(update) && typeof title === "string"
    ? { ...result, title: commandTitle(title) }
    : result;
};

// An execute tool call's title is its command (an editor draws it as one), so it is what runs, in
// an update as in a request. A tool_call_update that names no kind may be an execute call's, so its
// title is treated the same. An update cannot be declined, so a command whose escape is over RUN_MAX
// shows its head and its tail, cut between escapes, around a visible marker naming the bytes not
// shown and the sha256 of the whole escaped text, so a hidden middle never passes as the command.
// The whole command stays in the thread's transcript (`thread_read`) and the call's raw input.
const runsTitle = (update: Json): boolean => {
  const kind = update["kind"];
  return (
    (update["sessionUpdate"] === "tool_call" || update["sessionUpdate"] === "tool_call_update") &&
    (kind === "execute" || (kind === undefined && update["sessionUpdate"] === "tool_call_update"))
  );
};
const commandTitle = (title: string): string => {
  const escaped = escapedText(title);
  if (escaped.length <= RUN_MAX) return escaped;
  // One escape per character, so no cut falls inside an escape.
  const tokens = Array.from(title, (point) => escapedText(point));
  const side = Math.floor((RUN_MAX - MARKER_ROOM) / 2);
  const head = fitting(tokens, side);
  const tail = fitting([...tokens].reverse(), side);
  const hidden = tokens.slice(head, tokens.length - tail).join("");
  const sha = new Bun.CryptoHasher("sha256").update(escaped).digest("hex").slice(0, 12);
  const bytes = new TextEncoder().encode(hidden).length;
  return `${tokens.slice(0, head).join("")}…[${bytes} bytes not shown, sha256 ${sha}]…${tokens.slice(tokens.length - tail).join("")}`;
};

/** The most characters the marker of a hidden middle can take. */
const MARKER_ROOM = 64;

/** How many of `tokens`, from the front, fit in `room` characters. */
const fitting = (tokens: readonly string[], room: number): number => {
  let count = 0;
  for (let used = 0; count < tokens.length; count += 1) {
    const next = (tokens[count] ?? "").length;
    if (used + next > room) break;
    used += next;
  }
  return count;
};

/** The fields of a diff whose text is lines (v1 and v2); any other string in a diff is escaped whole. */
const DIFF_TEXT: ReadonlySet<string> = new Set(["oldText", "newText"]);

/** The most lines a diff's old or new text shows, each on its own; the rest is named by a visible last line. */
export const DIFF_LINES_MAX = 2000;

// A diff's text keeps its line feeds as its lines; inside each line everything hidden (a carriage
// return, U+2028/2029, NEL, any C0 or C1 control, ANSI, bidi controls and isolates) is escaped.
// A final line feed ends the last line and is no line of its own. Past DIFF_LINES_MAX lines the
// rest is not shown, and a last line says exactly how many.
const diffLines = (text: string): string => {
  if (text === "") return text;
  const ended = text.endsWith("\n");
  const all = (ended ? text.slice(0, -1) : text).split("\n");
  if (all.length <= DIFF_LINES_MAX) return `${all.map(escapedText).join("\n")}${ended ? "\n" : ""}`;
  const shown = all.slice(0, DIFF_LINES_MAX).map(escapedText).join("\n");
  return `${shown}\n[${all.length - DIFF_LINES_MAX} more lines]`;
};
