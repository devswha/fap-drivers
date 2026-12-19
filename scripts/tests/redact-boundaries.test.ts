import { expect, test } from "bun:test";
import { collidesWithMarker, HIDDEN, maskText } from "../src/core/redaction/redact.ts";

// Wherever a value stands across the boundaries of a JSON line's tokens (its spaces, quotes,
// digits, letters, keywords and syntax), the line it is masked in is still JSON and the value is
// gone from it. Seeded, so every run tries the same 2,000 placements in random lines.

const random = (start: number) => {
  let seed = start;
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), seed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
};

const next = random(0x5eed_2311);
const pick = <T>(items: readonly T[]): T => {
  const item = items[Math.floor(next() * items.length)];
  if (item === undefined) throw new Error("nothing to pick from");
  return item;
};
const spaces = (): string => " ".repeat(Math.floor(next() * 16));
const word = (): string =>
  Array.from({ length: 2 + Math.floor(next() * 8) }, () => pick("abcxyz019 -_".split(""))).join("");

const scalar = (): string =>
  pick([
    () => JSON.stringify(word()),
    () => String(Math.floor(next() * 1e9)),
    () => pick(["true", "false", "null"]),
  ])();

const value = (depth: number): string => {
  if (depth > 2 || next() < 0.5) return scalar();
  if (next() < 0.5)
    return `[${Array.from({ length: 1 + Math.floor(next() * 3) }, () => `${spaces()}${value(depth + 1)}${spaces()}`).join(",")}]`;
  const fields = Array.from(
    { length: 1 + Math.floor(next() * 3) },
    () =>
      `${spaces()}${JSON.stringify(word())}${spaces()}:${spaces()}${value(depth + 1)}${spaces()}`,
  );
  return `{${fields.join(",")}}`;
};

// The places where one kind of character gives way to another: a quote, a space, a digit, syntax.
const boundaries = (line: string): number[] => {
  const kind = (char: string | undefined) =>
    char === undefined
      ? ""
      : /\s/.test(char)
        ? "s"
        : /[\d]/.test(char)
          ? "d"
          : /["]/.test(char)
            ? "q"
            : /[,:[\]{}]/.test(char)
              ? "p"
              : "w";
  return Array.from({ length: line.length + 1 }, (_, at) => at).filter(
    (at) => kind(line[at - 1]) !== kind(line[at]),
  );
};

const admitted = (candidate: string): boolean =>
  candidate.length >= 8 &&
  !/^[\s,:[\]{}]+$/.test(candidate) &&
  !collidesWithMarker(candidate) &&
  !candidate.includes(HIDDEN);

test("a value placed at the boundaries of a random JSON line's tokens is gone from it, and it stays JSON", () => {
  const failed: { line: string; value: string; masked: string }[] = [];
  let tried = 0;
  while (tried < 2_000) {
    const line = value(0);
    const edges = boundaries(line);
    const start = Math.max(0, pick(edges) - Math.floor(next() * 3));
    const candidate = line.slice(start, start + 8 + Math.floor(next() * 23));
    if (!admitted(candidate)) continue;
    tried += 1;
    const masked = maskText([candidate], line);
    let parses = true;
    try {
      JSON.parse(masked);
    } catch {
      parses = false;
    }
    if (!parses || masked.includes(candidate)) failed.push({ line, value: candidate, masked });
  }

  expect({ tried, failed: failed.length, first: failed.slice(0, 3) }).toEqual({
    tried: 2_000,
    failed: 0,
    first: [],
  });
});

test("seven spaces and a quote placed before a string's opening quote are gone, and the line stays JSON", () => {
  const line = `{              "alpha": "abc"}`;
  const candidate = `       "`;

  const masked = maskText([candidate], line);

  expect(masked.includes(candidate)).toBe(false);
  expect(() => JSON.parse(masked)).not.toThrow();
});

// The reviewer's shape: a top-level JSON string (or document) with whitespace runs before and
// after it, the value cut across those runs and the string's quotes.
test("a value across the whitespace around a top-level JSON string is gone from it, and it stays JSON", () => {
  const failed: { line: string; value: string; masked: string }[] = [];
  let tried = 0;
  while (tried < 10_000) {
    const line = `${spaces()}${next() < 0.7 ? JSON.stringify(word()) : value(1)}${spaces()}`;
    const edges = boundaries(line);
    const start = Math.max(0, pick(edges) - Math.floor(next() * 3));
    const candidate = line.slice(start, start + 8 + Math.floor(next() * 23));
    if (!admitted(candidate)) continue;
    tried += 1;
    const masked = maskText([candidate], line);
    let parses = true;
    try {
      JSON.parse(masked);
    } catch {
      parses = false;
    }
    if (!parses || masked.includes(candidate)) failed.push({ line, value: candidate, masked });
  }

  expect({ tried, failed: failed.length, first: failed.slice(0, 3) }).toEqual({
    tried: 10_000,
    failed: 0,
    first: [],
  });
});

// A JSON document written `depth` strings deep, a value standing as a number in it.
const nested = (depth: number, inner: string): string => {
  let text = inner;
  for (let level = 0; level < depth; level++) text = JSON.stringify({ doc: text });
  return text;
};

// Every level of `text` read back: each "doc" string parsed again, down to the innermost.
const levels = (text: string, depth: number): unknown[] => {
  const read: unknown[] = [];
  let current = text;
  for (let level = 0; level <= depth; level++) {
    const parsed: unknown = JSON.parse(current);
    read.push(parsed);
    const doc = Reflect.get(Object(parsed), "doc");
    if (typeof doc !== "string") break;
    current = doc;
  }
  return read;
};

// What masking writes is the same at every depth, so no handed value can be spelled by it: two
// values handed together, one that makes a document the safe record and one cut from anything
// masking ever wrote at that depth, and the second is never found where it was not written.
test("masking creates no handed value at any depth from 0 to 8, and every level stays JSON", () => {
  const written = [JSON.stringify({ masked: HIDDEN }), JSON.stringify({ kind: "masked" }), HIDDEN];
  for (let depth = 0; depth <= 8; depth++) {
    const line = nested(depth, '{"n": 123456789, "ok": true}');
    let escaped = written.join(" ");
    for (let level = 0; level < depth; level++) escaped = JSON.stringify(escaped).slice(1, -1);
    for (let size = 8; size <= 16; size++) {
      for (let start = 0; start + size <= escaped.length; start += 3) {
        const second = escaped.slice(start, start + size);
        if (!admitted(second) || line.includes(second)) continue;
        const masked = maskText(["123456789", second], line);

        expect({ depth, second, created: masked.includes(second) }).toEqual({
          depth,
          second,
          created: false,
        });
      }
    }
    const masked = maskText(["123456789"], line);
    expect({ depth, read: levels(masked, depth).length }).toEqual({ depth, read: depth + 1 });
    expect(masked.includes("123456789")).toBe(false);
  }
});

// A line a value makes the safe record keeps nothing of what it held, its whitespace included;
// only its terminator stays.
test("a whole line made the safe record keeps none of its own whitespace", () => {
  const records = new Set<string>();
  for (const line of ['   {"n": 123456789}   ', '\t{"n": 123456789}\t', "  [123456789]  "]) {
    for (const end of ["\n", "\r\n", ""]) {
      const masked = maskText(["123456789"], `${line}${end}`);
      const record = masked.slice(0, masked.length - end.length);

      expect({ line, end, kept: masked.endsWith(end), padded: record !== record.trim() }).toEqual({
        line,
        end,
        kept: true,
        padded: false,
      });
      records.add(record);
    }
  }
  expect(records.size).toBe(1);
  // A carriage return with no newline after it is part of the line, not a terminator.
  const record = [...records].join("");
  expect(maskText(["12345678"], "12345678\r")).toBe(record);
  expect(maskText(["12345678"], "12345678\r\n")).toBe(`${record}\r\n`);
  expect(maskText(["12345678"], "12345678\r\n12345678\r")).toBe(`${record}\r\n${record}`);
  expect(() => JSON.parse([...records].join(""))).not.toThrow();
});
