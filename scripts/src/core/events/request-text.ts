// The text an agent writes in a request (its title, description, question and option names) is
// shown to a person: by the editor a face hands it to, in a terminal reading the thread's log. So
// the wire keeps none of what a terminal or an editor would act on, and keeps it short enough to
// show: escape sequences go whole, then every hidden character (`isHidden`) but a newline and a
// tab, and what is past the limit is cut, between characters, with a marker that says so. The line
// and paragraph separators become newlines. `_meta` is never text; it stays the structured value
// the agent sent.

/** The most characters of one text field of an agent's request that go on, marker included. */
export const REQUEST_TEXT_MAX = 4096;
/** The most characters of a request's `_meta` JSON the wire keeps; a larger one is left out. */
export const REQUEST_META_MAX = 8192;
/** Whether a request's `_meta` is small enough to keep in the thread's log and pass on. */
export const requestMetaFits = (meta: unknown): boolean =>
  JSON.stringify(meta).length <= REQUEST_META_MAX;
/** What ends a text field the limit cut. */
export const TRUNCATED = "… [truncated]";

const ESC = 0x1b;
const BEL = 0x07;
const C1_CSI = 0x9b;
const C1_ST = 0x9c;
// The C1 forms of the strings (DCS, SOS, OSC, PM, APC) and the ESC letters that open them.
const C1_STRINGS = new Set([0x90, 0x98, 0x9d, 0x9e, 0x9f]);
const ESC_STRINGS = new Set(["]", "P", "X", "^", "_"]);

// A character that acts on a terminal or an editor, or that changes how the text around it reads
// without showing itself, chosen by Unicode property so a new one is caught by its category: a
// control (Cc: C0, DEL, C1), a format character (Cf: bidirectional marks, embeddings, overrides and
// isolates, zero-width spaces and joiners, the soft hyphen, the Arabic letter mark, tag
// characters, the BOM, the Mongolian vowel separator), a line or paragraph separator (Zl, Zp), a
// space other than U+0020 (Zs), a surrogate (Cs), a private-use or unassigned code point (Co, Cn),
// a default-ignorable code point (variation selectors, the combining grapheme joiner, the Hangul
// fillers, the Khmer inherent vowels), and four that draw nothing: the braille blank, the object
// replacement character, the musical null notehead and a Khitan filler.
const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\p{Co}\p{Cn}\p{Default_Ignorable_Code_Point}\u2800\ufffc\u{1d159}]|\u{16fe4}|(?! )\p{Zs}/u;

/** Whether the code point is hidden: see HIDDEN. */
export const isHidden = (code: number): boolean => HIDDEN.test(String.fromCodePoint(code));

// The line and paragraph separators break a line as a newline does.
const isSeparator = (code: number): boolean => code === 0x2028 || code === 0x2029;

const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

// How many UTF-16 units the character at `at` takes: two for a whole surrogate pair.
const unitsAt = (text: string, at: number): number =>
  isHigh(text.charCodeAt(at)) && isLow(text.charCodeAt(at + 1)) ? 2 : 1;

// Past a control sequence (CSI): parameter bytes, intermediate bytes, then its one final byte.
const pastSequence = (text: string, at: number): number => {
  let next = at;
  while (next < text.length && text.charCodeAt(next) >= 0x30 && text.charCodeAt(next) <= 0x3f)
    next += 1;
  while (next < text.length && text.charCodeAt(next) >= 0x20 && text.charCodeAt(next) <= 0x2f)
    next += 1;
  const final = text.charCodeAt(next);
  return final >= 0x40 && final <= 0x7e ? next + 1 : next;
};

// Past a string (OSC, DCS and the like): up to and over BEL, ESC \ or ST, or to the end.
const pastString = (text: string, at: number): number => {
  for (let next = at; next < text.length; next += 1) {
    const code = text.charCodeAt(next);
    if (code === BEL || code === C1_ST) return next + 1;
    if (code === ESC) return text[next + 1] === "\\" ? next + 2 : next;
  }
  return text.length;
};

// Escape sequences go whole (ESC or its one-byte C1 form and what follows it: a control sequence
// to its final byte, a string to its terminator, or one more character), then every other control
// character but a newline and a tab.
const shown = (text: string): string => {
  let kept = "";
  let at = 0;
  while (at < text.length) {
    const code = text.charCodeAt(at);
    if (code === ESC) {
      const opener = text[at + 1] ?? "";
      if (opener === "[") at = pastSequence(text, at + 2);
      else if (ESC_STRINGS.has(opener)) at = pastString(text, at + 2);
      else at += opener === "" ? 1 : 1 + unitsAt(text, at + 1);
    } else if (code === C1_CSI) at = pastSequence(text, at + 1);
    else if (C1_STRINGS.has(code)) at = pastString(text, at + 1);
    else if (isSeparator(code)) {
      kept += "\n";
      at += 1;
    } else {
      const units = unitsAt(text, at);
      const point = text.codePointAt(at) ?? code;
      // A lone surrogate is no character; it is hidden like a control (Cs).
      const lone = units === 1 && (isHigh(code) || isLow(code));
      if (code === 0x0a || code === 0x09 || (!lone && !isHidden(point)))
        kept += text.slice(at, at + units);
      at += units;
    }
  }
  return kept;
};

/** Whether `text` holds nothing the rule would take out, and no newline or tab either. */
export const isShowable = (text: string): boolean =>
  shown(text) === text && !text.includes("\n") && !text.includes("\t");

/** `text` stripped by the rule but not cut: for a body (a message) that must arrive whole. */
export const strippedText = (text: string): string => shown(text);

/** `value` as text fit to show a person, or undefined when it is no string. */
export const requestText = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const clean = shown(value);
  if (clean.length <= REQUEST_TEXT_MAX) return clean;
  // The cut falls between characters, never inside a surrogate pair.
  let cut = REQUEST_TEXT_MAX - TRUNCATED.length;
  if (isHigh(clean.charCodeAt(cut - 1))) cut -= 1;
  return `${clean.slice(0, cut)}${TRUNCATED}`;
};

// The escape form, for what will run (a command, its folder, a tool call's raw input, a diff), which
// a person approves and must read character for character. It is never cut: what does not fit is
// not shown at all (the face declines it). Its grammar:
//   a backslash                      -> \\ (two backslashes)
//   a hidden character below U+0100  -> \xHH (newline and tab included)
//   a hidden character up to U+FFFF  -> \uHHHH
//   a hidden character above U+FFFF  -> \u{H...}, its hex digits in braces
//   any other character              -> itself
// Digits are lower-case. A backslash in the escaped text always begins an escape, so the form is
// unambiguous and reads back to the same characters (unescapedText).
/** `text` in the escape form, whole. */
export const escapedText = (text: string): string => {
  let out = "";
  for (let at = 0; at < text.length;) {
    const code = text.charCodeAt(at);
    const units = unitsAt(text, at);
    const point = units === 2 ? (text.codePointAt(at) ?? code) : code;
    const lone = units === 1 && (isHigh(code) || isLow(code));
    if (code === 0x5c) out += "\\\\";
    else if (lone || isHidden(point) || code === 0x0a || code === 0x09)
      out +=
        point < 0x100
          ? `\\x${point.toString(16).padStart(2, "0")}`
          : point <= 0xffff
            ? `\\u${point.toString(16).padStart(4, "0")}`
            : `\\u{${point.toString(16)}}`;
    else out += text.slice(at, at + units);
    at += units;
  }
  return out;
};

/** The characters an escaped text stands for: the inverse of `escapedText`. */
export const unescapedText = (text: string): string =>
  text.replace(/\\(\\|x[0-9a-f]{2}|u[0-9a-f]{4}|u\{[0-9a-f]+\})/g, (_, escape: string) => {
    if (escape === "\\") return "\\";
    const hex = escape.startsWith("u{") ? escape.slice(2, -1) : escape.slice(1);
    return String.fromCodePoint(Number.parseInt(hex, 16));
  });
