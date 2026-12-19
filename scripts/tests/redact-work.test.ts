import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import * as literals from "../src/core/redaction/json-literals.ts";
import { HIDDEN, lineRedactor, maskText } from "../src/core/redaction/redact.ts";

// Masking a line does work in proportion to its length: every JSON string literal is opened once,
// at a quote that is not itself escaped, and an escaped string inside it is reached by decoding
// the outer one. The line here is ~200 KB: a log prefix, then a stream-json record whose string
// holds a line-numbered transcript whose tool input holds JSON again, the value three strings
// deep and reachable only by decoding all three. Work is counted in literal openings, never in
// time: the masker may open at most one literal per quote character the line holds.

const VALUE = "synthetic-sécret-Value9";
const ESCAPED = "synthetic-s\\u00E9cret-Value9";

const original = literals.literalAt;
const opened = spyOn(literals, "literalAt").mockImplementation(original);

afterEach(() => {
  opened.mockImplementation(original);
});

afterAll(() => {
  opened.mockRestore();
});

const nestedLine = (): string => {
  const list = Array.from({ length: 2_800 }, (_, i) => ({ k: `key${i}`, v: `val "q" ${i}` }));
  const command = `{"list":${JSON.stringify(list)},"secret":"${ESCAPED}"}`;
  const transcript = `     1→${JSON.stringify({ type: "assistant", input: { command } })}`;
  return `t0001 log: ${JSON.stringify({ type: "user", content: transcript })}`;
};

const innermost = (masked: string): unknown => {
  const record: unknown = JSON.parse(masked.slice("t0001 log: ".length));
  const content = Reflect.get(Object(record), "content");
  if (typeof content !== "string") throw new Error("no transcript in the masked line");
  const transcript: unknown = JSON.parse(content.slice("     1→".length));
  const command = Reflect.get(Object(Reflect.get(Object(transcript), "input")), "command");
  if (typeof command !== "string") throw new Error("no command in the masked transcript");
  return Reflect.get(Object(JSON.parse(command)), "secret");
};

// Allows one opening per quote character, and stops the masker as soon as it asks for more.
const budgeted = (line: string): { readonly calls: () => number } => {
  const budget = line.split('"').length - 1;
  let calls = 0;
  opened.mockImplementation((text, start) => {
    calls += 1;
    if (calls > budget) throw new Error(`more than ${budget} literal openings`);
    return original(text, start);
  });
  return { calls: () => calls };
};

test("a 200 KB line with JSON escaped three deep is masked opening each literal at most once", () => {
  const line = nestedLine();
  const work = budgeted(line);

  const masked = maskText([VALUE], line);

  expect(line.length).toBe(202_350);
  expect(work.calls()).toBe(11_233);
  expect(innermost(masked)).toBe(HIDDEN);
});

test("the same line through a stream masker cut into chunks costs no more openings", () => {
  const line = `${nestedLine()}\n`;
  const work = budgeted(line);
  const redactor = lineRedactor([VALUE]);

  let out = "";
  for (let at = 0; at < line.length; at += 4_096) out += redactor.push(line.slice(at, at + 4_096));
  out += redactor.end();

  expect(work.calls()).toBeGreaterThan(0);
  expect(innermost(out.trimEnd())).toBe(HIDDEN);
});
