// The text an agent writes in a request (its title, description, question and option names) is
// shown to a person: by the editor a face hands it to, in a terminal reading the thread's log. So
// the wire keeps none of what a terminal or an editor would act on, and keeps it short enough to
// show: escape sequences go whole, then every other control character but a newline and a tab, and
// what is past the limit is cut, with a marker that says so. `_meta` is never text; it stays the
// structured value the agent sent.

/** The most characters of one text field of an agent's request that go on, marker included. */
export const REQUEST_TEXT_MAX = 4096;
/** What ends a text field the limit cut. */
export const TRUNCATED = "… [truncated]";

const ESC = 0x1b;
const BEL = 0x07;
const C1_CSI = 0x9b;
const C1_ST = 0x9c;
// The C1 forms of the strings (DCS, SOS, OSC, PM, APC) and the ESC letters that open them.
const C1_STRINGS = new Set([0x90, 0x98, 0x9d, 0x9e, 0x9f]);
const ESC_STRINGS = new Set(["]", "P", "X", "^", "_"]);

const isControl = (code: number): boolean =>
  (code < 0x20 && code !== 0x0a && code !== 0x09) || (code >= 0x7f && code <= 0x9f);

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
      else at += opener === "" ? 1 : 2;
    } else if (code === C1_CSI) at = pastSequence(text, at + 1);
    else if (C1_STRINGS.has(code)) at = pastString(text, at + 1);
    else {
      if (!isControl(code)) kept += text[at];
      at += 1;
    }
  }
  return kept;
};

/** `value` as text fit to show a person, or undefined when it is no string. */
export const requestText = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const clean = shown(value);
  return clean.length <= REQUEST_TEXT_MAX
    ? clean
    : `${clean.slice(0, REQUEST_TEXT_MAX - TRUNCATED.length)}${TRUNCATED}`;
};
