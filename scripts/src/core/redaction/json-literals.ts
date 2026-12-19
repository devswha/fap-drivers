// JSON string literals, numbers and keywords as they sit in text: where each starts and ends, and what a
// string decodes to whatever escapes its writer chose (\uXXXX in either case, \/, \u0026). A
// literal never spans a newline; one that is not closed on its line, or holds an escape JSON
// does not have, is no literal.

const SIMPLE: Readonly<Record<string, string>> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
};

const HEX = /^[0-9a-fA-F]{4}$/;

/** What decoding gave, each decoded character with the range of the source it came from. */
export type Decoded = {
  readonly text: string;
  readonly from: readonly number[];
  readonly to: readonly number[];
};

type Range = {
  readonly start: number;
  /** Just past the token: past the closing quote of a string. */
  readonly end: number;
};

/** A string with its decoded text mapped to the source; a number or keyword as written. */
export type StringToken = Range & Decoded & { readonly kind: "string" };
export type Token =
  | StringToken
  | (Range & { readonly kind: "number" | "keyword"; readonly text: string });

type Mapping = { text: string; readonly from: number[]; readonly to: number[] };

const put = (into: Mapping, char: string, start: number, end: number): void => {
  into.text += char;
  into.from.push(start);
  into.to.push(end);
};

// The JSON escape at `at` (a backslash): the character it stands for and how long it is.
const escapeAt = (text: string, at: number): { char: string; size: number } | undefined => {
  const code = text[at + 1] ?? "";
  if (code === "u") {
    const hex = text.slice(at + 2, at + 6);
    return HEX.test(hex)
      ? { char: String.fromCharCode(Number.parseInt(hex, 16)), size: 6 }
      : undefined;
  }
  const simple = SIMPLE[code];
  return simple === undefined ? undefined : { char: simple, size: 2 };
};

/** The string literal opened by the quote at `start` in `text`, when it is one. */
export const literalAt = (text: string, start: number): StringToken | undefined => {
  const decoded: Mapping = { text: "", from: [], to: [] };
  for (let at = start + 1; at < text.length; at++) {
    const char = text[at] ?? "";
    if (char === '"') return { kind: "string", start, end: at + 1, ...decoded };
    if (char === "\n") return undefined;
    if (char !== "\\") {
      put(decoded, char, at, at + 1);
      continue;
    }
    const escape = escapeAt(text, at);
    if (escape === undefined) return undefined;
    put(decoded, escape.char, at, at + escape.size);
    at += escape.size - 1;
  }
  return undefined;
};

/**
 * `text` decoded once, whatever it is: each literal as literalAt reads it from a quote that is
 * not itself escaped, and every escape between literals too, so a JSON body escaped once more and
 * written outside any quotes is read as well. What is no escape stays as it is. One pass.
 */
export const decodeOnce = (text: string): Decoded => {
  const decoded: Mapping = { text: "", from: [], to: [] };
  for (let at = 0; at < text.length;) {
    const char = text[at] ?? "";
    const literal = char === '"' ? literalAt(text, at) : undefined;
    if (literal !== undefined) {
      put(decoded, '"', at, at + 1);
      for (let index = 0; index < literal.text.length; index++) {
        put(decoded, literal.text[index] ?? "", literal.from[index] ?? at, literal.to[index] ?? at);
      }
      put(decoded, '"', literal.end - 1, literal.end);
      at = literal.end;
      continue;
    }
    const escape = char === "\\" ? escapeAt(text, at) : undefined;
    put(decoded, escape?.char ?? char, at, at + (escape?.size ?? 1));
    at += escape?.size ?? 1;
  }
  return decoded;
};

export const isJsonText = (text: string): boolean => {
  try {
    JSON.parse(text);
    return true;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
};

const SCALAR = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/** The strings, numbers and keywords of a valid JSON text, in order. */
export const jsonTokens = (json: string): Token[] => {
  const tokens: Token[] = [];
  for (let at = 0; at < json.length;) {
    if (json[at] === '"') {
      const literal = literalAt(json, at);
      if (literal === undefined) return tokens;
      tokens.push(literal);
      at = literal.end;
      continue;
    }
    SCALAR.lastIndex = at;
    const scalar = SCALAR.exec(json)?.[0];
    if (scalar === undefined) {
      at += 1;
      continue;
    }
    const kind = /^[a-z]/.test(scalar) ? "keyword" : "number";
    tokens.push({ kind, start: at, end: at + scalar.length, text: scalar });
    at += scalar.length;
  }
  return tokens;
};
