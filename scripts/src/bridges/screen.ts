// A terminal agent's answer is what its screen gained during the turn, after the echo of the
// message and without the input box and status chrome the agent redraws under it.
const CHROME = /^[\s─━│┃╭╮╰╯┌┐└┘├┤┬┴┼═║╔╗╚╝>›❯▌▐█░▒▓•·…⏵⏸⎿✻✶✳✢*-]*$/u;

const isChrome = (line: string): boolean => line.trim() === "" || CHROME.test(line);

const stripMarker = (line: string): string => line.replace(/^(\s*)[●⏺◆•*>›❯]\s/u, "$1  ").trimEnd();

// The input box and status lines at the bottom are redrawn every turn; the content above them
// is what the next screen continues from.
const contentOf = (lines: readonly string[]): string[] => {
  const box = lines.findLastIndex((line) => /^\s*(?:[╭┌]|[─━═]{3,})/u.test(line));
  const above = box === -1 ? [...lines] : lines.slice(0, box);
  while (above.length > 0 && isChrome(above.at(-1) ?? "")) above.pop();
  return above;
};

// The read after the turn holds the same history window, scrolled up by however many lines the
// turn added once the window is full; a wider read holds the old content whole, further down.
// The latest place the old content lines up is the real one (an earlier one would only match by
// repetition), and everything past the old content is what the turn added. Undefined when it
// lines up nowhere: the turn added more than the read holds.
// Require at least three overlapping lines when only a suffix of `before` fits in `after`,
// preventing a single repeated tail line from falsely anchoring a long answer mid-output.
const MIN_PARTIAL_OVERLAP = 3;

const newSince = (before: readonly string[], after: readonly string[]): string[] | undefined => {
  const content = contentOf(before);
  if (content.length === 0) return [...after];
  const minOverlap = Math.min(content.length, MIN_PARTIAL_OVERLAP);
  for (
    let offset = after.length - content.length;
    offset >= minOverlap - content.length;
    offset -= 1
  ) {
    if (content.every((line, at) => at + offset < 0 || after[at + offset] === line)) {
      return after.slice(offset + content.length);
    }
  }
  return undefined;
};

// Each wider read doubles the last; past MAX_LINES the start of the answer is given up.
const MAX_LINES = 25_600;

const PROBE = 12;
const TAIL_LINES = 3;

// The message's last lines, trimmed, found in order on consecutive screen lines; one line of it
// alone may also occur inside the echo (a schema's closing braces).
const tailAt = (lines: readonly string[], tail: readonly string[]): number =>
  lines.findIndex((_, at) =>
    tail.every((part, index) => (lines[at - tail.length + 1 + index] ?? "").trim().endsWith(part)),
  );

// The echo comes first in what is new, so the first line that closes it ends it: herdr-core's
// `</hc>` tag when it marks the send, else the first line holding the end of the message. Taking
// the first match keeps a message ending in `}` from matching the closing brace of the answer.
const echoEnd = (lines: readonly string[], message: string): number => {
  const tag = lines.findIndex((line) => line.includes("</hc>"));
  if (tag !== -1) return tag;
  const parts = message
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const tail = parts.slice(-TAIL_LINES);
  if (tail.length > 1) {
    const block = tailAt(lines, tail);
    if (block !== -1) return block;
  }
  // A last line long enough to wrap is found by its end alone.
  const probe = (parts.at(-1) ?? "").slice(-PROBE);
  return probe === "" ? -1 : lines.findIndex((line) => line.includes(probe));
};

export const answerBetween = (before: string, after: string, message: string): string => {
  const lines = after.split("\n");
  return answerIn(newSince(before.split("\n"), lines) ?? lines, message);
};

/**
 * The answer of a turn, reading the screen after it through `read(lines)`, wider until the screen
 * before the turn lines up in it, so an answer longer than one read comes back whole.
 */
export const readAnswer = async (
  before: string,
  message: string,
  read: (lines: number) => Promise<string>,
  lines: number,
): Promise<string> => {
  const old = before.split("\n");
  let after = (await read(lines)).split("\n");
  let fresh = newSince(old, after);
  for (let wider = lines * 2; fresh === undefined && wider <= MAX_LINES; wider *= 2) {
    const next = (await read(wider)).split("\n");
    if (next.length <= after.length) break;
    after = next;
    fresh = newSince(old, after);
  }
  return answerIn(fresh ?? after, message);
};

const answerIn = (fresh: readonly string[], message: string): string => {
  const body = contentOf(fresh.slice(echoEnd(fresh, message) + 1)).map(stripMarker);
  // A folded thinking summary ("▸ Thought for 2s, 116 tokens") comes before the answer.
  while (body.length > 0 && (isChrome(body[0] ?? "") || /^\s*[▸▾]\s/u.test(body[0] ?? ""))) {
    body.shift();
  }
  // The agent indents its whole answer; the indent all lines share is not part of it.
  const indent = Math.min(
    ...body
      .filter((line) => line.trim() !== "")
      .map((line) => line.length - line.trimStart().length),
  );
  return body
    .map((line) => line.slice(Number.isFinite(indent) ? indent : 0))
    .join("\n")
    .trim();
};
