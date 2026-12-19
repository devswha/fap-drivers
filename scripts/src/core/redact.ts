import { decodeOnce } from "./json-literals.ts";
import { cutsOf, HIDDEN, merge, occurrences, RECORD, render, type Span } from "./value-cuts.ts";

export { HIDDEN, RECORD };

// What is hidden, and what is not. Covered: a handed value written as it is; inside a JSON string,
// with any escape JSON allows (\uXXXX in either case, \/, \u0026 and the rest), at any depth of
// strings escaped inside strings, inside or outside quotes; and a value cut across chunks, lines
// or nesting levels. Not covered: an encoding the child applies itself, such as base64, hex,
// URL-encoding or a number written another way (exponent notation, other digits). A child that
// re-encodes a credential so is outside what this masker can recognize.

// A handed value of fewer characters than this is refused by name before anything is posted (handed.ts):
// hiding one would rewrite unrelated output (an exit code "7", a switch "1"), and leaving it
// raw would store it. Every value that is accepted is hidden everywhere.
export const MIN_HANDED = 8;

// How much of a handed value text's last held bytes must match to be taken for its start, when no
// later byte can decide them: a shorter match is the text's own end (`printf v1.2.3`).
export const VALUE_START = 8;

/** The bytes that would complete a value held bytes begin, as their length and sha256 only. */
export type Rest = { readonly length: number; readonly digest: Buffer };
const sha256 = (bytes: Buffer): Buffer => new Bun.CryptoHasher("sha256").update(bytes).digest();

/** Whether `bytes` begin with one of the `rests`. */
export const completes = (rests: readonly Rest[], bytes: Buffer): boolean =>
  rests.some(
    (rest) =>
      rest.length <= bytes.length && sha256(bytes.subarray(0, rest.length)).equals(rest.digest),
  );

// Each form a value takes in text a child writes: as written, inside a JSON string, and with
// every non-ASCII character \u-escaped as some JSON writers do (other escapes are read by
// decoding: value-cuts.ts). Longest first, so the first is the longest a stream holds
// back. "" is no form: it hides nothing.
// A value copied into base64 text (an agent that prints an encoded credential, a base64 string in
// a tool's raw output) shows the same run of characters wherever it starts, one run for each of
// the three byte alignments: the characters that encode only the value's own bits. Masking those
// runs hides the copy. A value of MIN_HANDED bytes gives runs of at least 10 characters; a
// shorter run (only a value under that minimum, which a caller cannot hand) would match unrelated
// base64 by chance, so it is not a form.
const BASE64_RUN = 10;
const base64Runs = (value: string): string[] => {
  const bytes = Buffer.from(value, "utf8");
  return [0, 1, 2]
    .map((shift) => {
      const text = Buffer.concat([Buffer.alloc(shift), bytes]).toString("base64");
      const first = Math.ceil((8 * shift) / 6);
      const last = Math.floor((8 * (shift + bytes.length)) / 6);
      return text.slice(first, last);
    })
    .filter((run) => run.length >= BASE64_RUN);
};

const formsOf = (values: readonly string[]): string[] => {
  const forms = values
    .filter((value) => value !== "")
    .flatMap((value) => [value, ...base64Runs(value)])
    .flatMap((value) => {
      const json = JSON.stringify(value).slice(1, -1);
      const ascii = json.replace(
        /[\u007f-\uffff]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
      );
      return [value, json, ascii];
    });
  return [...new Set(forms)].sort((a, b) => b.length - a.length);
};

// Masked text is raw pieces (holding no form) joined by what is written in place of a value: the
// marker, or the safe record that stands for a whole JSON text, both the same at any depth. A
// form can reappear only inside one of those, around a whole one, or across its edge, so a value
// is admitted only when none of its forms can.
const WRITTEN = [HIDDEN, RECORD];

export const collidesWithMarker = (value: string): boolean =>
  formsOf([value]).some((form) =>
    WRITTEN.some((written) => {
      if (written.includes(form) || form.includes(written)) return true;
      for (let size = 1; size < Math.min(form.length, written.length); size++) {
        if (written.endsWith(form.slice(0, size)) || written.startsWith(form.slice(-size)))
          return true;
      }
      return false;
    }),
  );

const spansOf = (forms: readonly string[], text: string): Span[] => merge(occurrences(forms, text));

const hideAll = (forms: readonly string[], text: string): string => {
  let out = "";
  let at = 0;
  for (const span of spansOf(forms, text)) {
    out += text.slice(at, span.start) + HIDDEN;
    at = span.end;
  }
  return out + text.slice(at);
};

// Every value in `text` hidden where it stands, raw or escaped at any depth (value-cuts.ts), and
// nothing else changed.
const hideText = (forms: readonly string[], text: string): string =>
  render(text, cutsOf(forms, text));

/** `text` with every handed value hidden, in any of its forms and inside any JSON string in it. */
export const maskText = (values: readonly string[], text: string): string =>
  hideText(formsOf(values), text);

/** The names in `handed` whose value `text` holds in any form, a JSON-escaped one included. */
export const handedIn = (
  handed: Readonly<Record<string, string>>,
  text: string,
  valuesFor: (name: string, value: string) => readonly string[] = (_, value) => [value],
): string[] =>
  Object.entries(handed)
    .filter(([name, value]) => maskText(valuesFor(name, value), text) !== text)
    .map(([name]) => name)
    .sort();

// The fields of the SDK's own records whose content a harness wrote, keys included: a tool call's
// input and a structured answer. Every other key of a record is the SDK's own and stays as it is.
const FREE_FORM = new Set(["input", "structured_output"]);

const hideJson = (forms: readonly string[], json: unknown, keys: boolean): unknown => {
  if (typeof json === "string") return hideText(forms, json);
  if (typeof json === "number")
    return hideAll(forms, String(json)) === String(json) ? json : HIDDEN;
  if (Array.isArray(json)) return json.map((item) => hideJson(forms, item, keys));
  if (typeof json === "object" && json !== null) {
    return Object.fromEntries(
      Object.entries(json).map(([key, item]) => [
        keys ? hideText(forms, key) : key,
        hideJson(forms, item, keys || FREE_FORM.has(key)),
      ]),
    );
  }
  return json;
};

/**
 * Data a hook or a harness gave (a thrown record, a refusal's details), which nothing here owns:
 * every key and every value at every depth is masked, with no field left as the SDK's own.
 */
export const maskUntrusted = (values: readonly string[], data: unknown): unknown =>
  hideJson(formsOf(values), data, true);

/**
 * A record this process writes (a turn result, an event) with every handed value hidden in its
 * strings and numbers, and in the keys of what a harness wrote: a number that holds one is
 * written as the marker, a string. The record's own keys are never renamed.
 */
export const maskJson = (
  values: readonly string[],
  json: Readonly<Record<string, unknown>>,
): unknown => {
  const forms = formsOf(values);
  if (forms.length === 0) return json;
  return Object.fromEntries(
    Object.entries(json).map(([key, value]) => [
      key,
      key === "kind" || key === "status" ? value : hideJson(forms, value, FREE_FORM.has(key)),
    ]),
  );
};

// Where what is certain ends in a stream's text: before the longest tail that could still begin a
// form, and before any run of forms that reaches past that point, since a form the next piece
// completes could overlap it.
const certainEnd = (forms: readonly string[], text: string): number => {
  const longest = forms[0]?.length ?? 0;
  let cut = text.length;
  for (let size = Math.min(text.length, longest - 1); size > 0; size--) {
    const tail = text.slice(-size);
    if (forms.some((form) => form.startsWith(tail))) {
      cut = text.length - size;
      break;
    }
  }
  const crossing = spansOf(forms, text).find((span) => span.end > cut);
  return crossing === undefined ? cut : Math.min(cut, crossing.start);
};

// Where an escape that the next piece may still complete starts at the end of `text`: a lone
// backslash, or \u with fewer than four hex digits after it; else the end of `text`.
const openEscape = (text: string): number => {
  for (let at = Math.max(0, text.length - 5); at < text.length; at++) {
    if (text[at] !== "\\") continue;
    let run = 0;
    for (let back = at - 1; back >= 0 && text[back] === "\\"; back--) run += 1;
    if (run % 2 === 1) continue;
    const rest = text.length - at;
    if (rest === 1 || (text[at + 1] === "u" && rest < 6)) return at;
  }
  return text.length;
};

// Where what is certain ends, read as written and as decoded at every depth: a decoded tail that
// could still begin a form holds back the characters it was read from.
const certainIn = (forms: readonly string[], text: string): number => {
  const open = openEscape(text);
  let cut = Math.min(open, certainEnd(forms, text));
  if (!text.includes("\\")) return cut;
  const decoded = decodeOnce(text.slice(0, open));
  if (decoded.text.length === open) return cut;
  const inner = certainIn(forms, decoded.text);
  if (inner < decoded.text.length) cut = Math.min(cut, decoded.from[inner] ?? cut);
  return cut;
};

/**
 * Hides handed values in one stream of text however it is cut, across chunks and newlines and
 * whatever the text is (JSON keys and numbers included): what could still be the start of a form
 * is held back until the next piece decides it, and given up by `end`.
 */
export const textRedactor = (values: readonly string[]) => formsRedactor(formsOf(values));

const formsRedactor = (forms: readonly string[]) => {
  const certain = (text: string) => certainEnd(forms, text);
  let held = "";
  return {
    push: (text: string): string => {
      const raw = held + text;
      const cut = certain(raw);
      held = raw.slice(cut);
      return hideAll(forms, raw.slice(0, cut));
    },
    end: (): string => {
      const rest = hideAll(forms, held);
      held = "";
      return rest;
    },
    /** What is held back, as it came: nothing in it was masked yet. */
    held: (): string => held,
  };
};

/**
 * `textRedactor` over bytes that need not be UTF-8, such as a terminal's output: each form is
 * matched as its UTF-8 bytes (read one byte to a character), so a value cut between two chunks,
 * even inside a multi-byte character, is held back until the next chunk decides it.
 */
export const bytesRedactor = (values: readonly string[]) => {
  const forms = formsOf(values)
    .map((form) => Buffer.from(form, "utf8").toString("latin1"))
    .sort((a, b) => b.length - a.length);
  const text = formsRedactor([...new Set(forms)]);
  return {
    push: (bytes: Uint8Array): Buffer =>
      Buffer.from(text.push(Buffer.from(bytes).toString("latin1")), "latin1"),
    end: (): Buffer => Buffer.from(text.end(), "latin1"),
    /** The bytes held back as they came: a possible start of a value, a whole one inside it maybe. */
    held: (): Buffer => Buffer.from(text.held(), "latin1"),
    /**
     * For each value the held bytes begin (none when nothing is held), the rest that would complete
     * it, longest first. Each is shorter than the longest form, and none keeps a byte of the value.
     */
    rests: (): Rest[] => {
      const held = text.held();
      return forms
        .filter((form) => held !== "" && form.startsWith(held))
        .map((form) => ({
          length: form.length - held.length,
          digest: sha256(Buffer.from(form.slice(held.length), "latin1")),
        }));
    },
    /**
     * Ends the stream when no later byte can decide what is held: held bytes begin a value (or a
     * value that holds another), so they are written as the mark, never in clear and never in part.
     * With a `floor`, a held tail that matches fewer than `floor` characters of every value it
     * could begin (or that value's whole length, when shorter) is taken as ordinary output and goes
     * out as written, any whole value inside it still masked.
     */
    close: (floor = 0): Buffer => {
      const held = text.held();
      const rest = text.end();
      if (held === "") return Buffer.alloc(0);
      const begun = forms.some((form) => {
        let same = 0;
        while (same < held.length && same < form.length && held[same] === form[same]) same += 1;
        return same > 0 && same >= Math.min(floor, form.length);
      });
      return Buffer.from(begun ? HIDDEN : rest, "latin1");
    },
  };
};

export type Redactor = { readonly push: (text: string) => string; readonly end: () => string };

/**
 * A stream masked as the child wrote it: whole lines, and so every literal and escaped field in
 * them, are held until their newline, and a value that runs on past a newline until it is
 * decided; what is certain is masked in one piece (hideText), so a value inside another and the
 * text between them are judged against the same characters whatever the cuts.
 */
export const lineRedactor = (values: readonly string[]): Redactor => {
  const forms = formsOf(values);
  let held = "";
  return {
    push: (chunk: string): string => {
      held += chunk;
      if (!chunk.includes("\n")) return "";
      const lines = held.lastIndexOf("\n") + 1;
      const sure = Math.min(lines, certainIn(forms, held));
      let cut = sure === lines ? sure : held.lastIndexOf("\n", sure - 1) + 1;
      // Never released inside a range a value covers, raw or decoded: the line it starts in waits.
      const cuts = cutsOf(forms, held);
      for (let at = cuts.length - 1; at >= 0; at--) {
        const covered = cuts[at];
        if (covered !== undefined && covered.start < cut && cut < covered.end)
          cut = held.lastIndexOf("\n", covered.start - 1) + 1;
      }
      const out = render(
        held.slice(0, cut),
        cuts.filter((each) => each.end <= cut),
      );
      held = held.slice(cut);
      return out;
    },
    end: (): string => {
      const rest = hideText(forms, held);
      held = "";
      return rest;
    },
  };
};
