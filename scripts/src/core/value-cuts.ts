import {
  decodeOnce,
  isJsonText,
  jsonTokens,
  type Decoded,
  type StringToken,
} from "./json-literals.ts";

// Where handed values stand in text a child wrote, as ranges of that text, and what is written in
// place of each. Values are found once over the whole text: where a form is written, and in the
// text decoded once (every literal and every escape between them, across lines), again while
// escapes remain, each decoded match mapped back to the characters it was read from. What is
// written is decided at the deepest level that owns the range: a string that is itself escaped
// text or a JSON document is judged by its own content, and a match that reaches past one
// string's content makes that JSON text the fixed safe record; a range never ends inside an
// escape. Everything no range covers is copied as the child wrote it.

export const HIDDEN = "<handed value>";

export type Span = { start: number; end: number };

/** A range of the text, what is written in its place, and how many strings deep it was decided. */
export type Cut = Span & { text: string; depth: number };

export const occurrences = (forms: readonly string[], text: string): Span[] => {
  const found: Span[] = [];
  for (const form of forms) {
    for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, at + 1)) {
      found.push({ start: at, end: at + form.length });
    }
  }
  return found;
};

// The overlapping cuts of each run as one: the deepest cut that covers the whole run decides what
// is written, else the widest (the deeper of two as wide), so a value inside another is hidden
// with it and a quoted marker owned by a nested document is never lost to a shallower one.
const joined = (cuts: readonly Cut[]): Cut[] => {
  const out: Cut[] = [];
  let group: Cut[] = [];
  const close = (): void => {
    let start = Number.POSITIVE_INFINITY;
    let end = Number.NEGATIVE_INFINITY;
    for (const cut of group) {
      start = Math.min(start, cut.start);
      end = Math.max(end, cut.end);
    }
    let owner: Cut | undefined;
    let whole = false;
    for (const cut of group) {
      const covers = cut.start === start && cut.end === end;
      const width = cut.end - cut.start;
      const best = owner === undefined ? -1 : owner.end - owner.start;
      const better =
        owner === undefined ||
        (covers && (!whole || cut.depth > owner.depth)) ||
        (!covers && !whole && (width > best || (width === best && cut.depth > owner.depth)));
      if (better) {
        owner = cut;
        whole = covers;
      }
    }
    if (owner !== undefined) out.push({ ...owner, start, end });
  };
  let reach = Number.NEGATIVE_INFINITY;
  for (const cut of [...cuts].sort((a, b) => a.start - b.start || b.end - a.end)) {
    if (group.length > 0 && cut.start >= reach) {
      close();
      group = [];
    }
    group.push(cut);
    reach = Math.max(group.length === 1 ? cut.end : reach, cut.end);
  }
  if (group.length > 0) close();
  return out;
};

export const merge = (spans: readonly Span[]): Span[] =>
  joined(spans.map((span) => ({ ...span, text: HIDDEN, depth: 0 })));

// The smallest index whose value is above (or, `inclusive`, at least) `at`, in an ascending list.
const firstPast = (values: readonly number[], at: number, inclusive: boolean): number => {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const value = values[middle] ?? 0;
    if (value > at || (inclusive && value === at)) high = middle;
    else low = middle + 1;
  }
  return low;
};

// A range of the source as the decoded characters it touches, whole escapes included.
const inside = (decoded: Decoded, span: Span): Span => ({
  start: firstPast(decoded.to, span.start, false),
  end: firstPast(decoded.from, span.end, true),
});

// A range of decoded characters as the source characters they were read from.
const outside = (decoded: Decoded, span: Span): Span => {
  const start = decoded.from[span.start] ?? 0;
  return { start, end: decoded.to[span.end - 1] ?? start };
};

// Where a form stands in `text`, raw or decoded at any depth, as ranges of `text`.
const matchesIn = (forms: readonly string[], text: string): Span[] => {
  const found = occurrences(forms, text);
  if (!text.includes("\\")) return found;
  const decoded = decodeOnce(text);
  if (decoded.text.length === text.length) return found;
  for (const span of matchesIn(forms, decoded.text)) found.push(outside(decoded, span));
  return found;
};

const isDocument = (text: string): boolean => /^\s*[[{]/.test(text) && isJsonText(text);

// Ranges of `text` hidden as they are, each widened to whole escapes so none is left half.
const bare = (text: string, spans: readonly Span[], depth: number): Cut[] => {
  const decoded = text.includes("\\") ? decodeOnce(text) : undefined;
  return spans.map((span) => ({
    ...(decoded === undefined ? span : outside(decoded, inside(decoded, span))),
    text: HIDDEN,
    depth,
  }));
};

// Ranges inside one string token, decided at the string's own level and mapped back.
const inString = (forms: readonly string[], token: StringToken, parts: Span[], depth: number) =>
  cutsAt(
    forms,
    token.text,
    depth + 1,
    parts.map((part) => inside(token, part)),
  ).map((cut) => ({ ...cut, ...outside(token, cut) }));

/**
 * What stands in place of a whole JSON text a value reaches past a string's content in. A JSON
 * value with no quote and no backslash, so it is written the same at any depth of strings.
 */
export const RECORD = "[null]";

// In a whole JSON text a match inside one string's content is hidden there, decided at the
// string's own level; any other match (one that touches whitespace, a quote, a number, a keyword,
// syntax or more than one token) makes the whole text the fixed safe record for this level.
const inJson = (forms: readonly string[], text: string, depth: number, spans: readonly Span[]) => {
  const tokens = jsonTokens(text);
  const parts = new Map<number, Span[]>();
  let next = 0;
  for (const span of merge(spans)) {
    while ((tokens[next]?.end ?? Number.POSITIVE_INFINITY) <= span.start) next += 1;
    const token = tokens[next];
    if (token?.kind !== "string" || span.start <= token.start || span.end >= token.end) {
      // The whole text, whitespace included (a line's own terminator is not part of it).
      return [{ start: 0, end: text.length, text: RECORD, depth }];
    }
    parts.set(next, [...(parts.get(next) ?? []), span]);
  }
  const cuts: Cut[] = [];
  for (const [at, list] of parts) {
    const token = tokens[at];
    if (token?.kind === "string") cuts.push(...inString(forms, token, list, depth));
  }
  return cuts;
};

// What to write for `spans` in `text`, `depth` strings deep: by tokens where `text` is JSON (a
// document inside a string, or a whole line), else the ranges themselves.
const cutsAt = (forms: readonly string[], text: string, depth: number, spans: readonly Span[]) => {
  if (spans.length === 0) return [];
  const json = depth === 0 ? isJsonText(text) : isDocument(text);
  return json ? inJson(forms, text, depth, spans) : bare(text, merge(spans), depth);
};

/**
 * Every place a form stands in `text`, merged and in order: a range over a newline is hidden as
 * it stands, any other is decided in its line (a whole JSON line by its tokens).
 */
export const cutsOf = (forms: readonly string[], text: string): Cut[] => {
  if (forms.length === 0) return [];
  const spans = merge(matchesIn(forms, text));
  if (spans.length === 0) return [];
  const newlines: number[] = [];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1)) newlines.push(at);
  const crossing = spans.filter(
    (span) => (newlines[firstPast(newlines, span.start, true)] ?? text.length) < span.end,
  );
  const across = new Set(crossing);
  const cuts: Cut[] = bare(text, crossing, 0);
  let line = 0;
  let mine: Span[] = [];
  const flush = (): void => {
    const start = line === 0 ? 0 : (newlines[line - 1] ?? 0) + 1;
    const end = newlines[line] ?? text.length;
    // The line's terminator is the input's own: the CR of a real CRLF stays outside the line, a
    // match reaching into it is cut at it, and only a match that is that CR alone takes it.
    const body = end - start - 1;
    const crlf =
      newlines[line] !== undefined &&
      text[end - 1] === "\r" &&
      mine.every((span) => span.start < body);
    const inLine = crlf ? mine.map((span) => ({ ...span, end: Math.min(span.end, body) })) : mine;
    for (const cut of cutsAt(forms, text.slice(start, crlf ? end - 1 : end), 0, inLine)) {
      cuts.push({ ...cut, start: cut.start + start, end: cut.end + start });
    }
    mine = [];
  };
  for (const span of spans) {
    if (across.has(span)) continue;
    const at = firstPast(newlines, span.start, true);
    if (at !== line && mine.length > 0) flush();
    line = at;
    const start = line === 0 ? 0 : (newlines[line - 1] ?? 0) + 1;
    mine.push({ start: span.start - start, end: span.end - start });
  }
  if (mine.length > 0) flush();
  return joined(cuts);
};

/** `text` with each cut written in place of what it covers, everything else as it was. */
export const render = (text: string, cuts: readonly Cut[]): string => {
  let out = "";
  let at = 0;
  for (const cut of cuts) {
    out += text.slice(at, cut.start) + cut.text;
    at = cut.end;
  }
  return out + text.slice(at);
};
