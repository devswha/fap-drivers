import { expect, test } from "bun:test";
import { HIDDEN, lineRedactor, maskJson, maskText } from "../src/core/redaction/redact.ts";

// Two handed values that overlap in what a child writes are hidden as one run: masking the longer
// one first must not leave the rest of the shorter one behind, whole or cut into chunks.

const LONG = "synthetic-overlap-abcdefgh";
const SHORT = "abcdefgh-tail-xyz12";
const TEXT = `x ${LONG.slice(0, -8)}abcdefgh-tail-xyz12 y`;
const FRAGMENTS = ["synthetic-overlap", "abcdefgh", "tail-xyz12"];

const fragmentsIn = (text: string): string[] => FRAGMENTS.filter((part) => text.includes(part));

test("overlapping handed values in text leave no fragment of either", () => {
  expect(maskText([LONG, SHORT], TEXT)).toBe(`x ${HIDDEN} y`);
  expect(maskText([SHORT, LONG], TEXT)).toBe(`x ${HIDDEN} y`);
});

test("overlapping handed values in a stored record leave no fragment of either", () => {
  expect(maskJson([LONG, SHORT], { kind: "note", text: TEXT })).toEqual({
    kind: "note",
    text: `x ${HIDDEN} y`,
  });
});

test("overlapping handed values cut at any point of a stream leave no fragment of either", () => {
  const line = `${TEXT}\n`;
  for (let cut = 0; cut <= line.length; cut++) {
    const redactor = lineRedactor([LONG, SHORT]);
    const out = redactor.push(line.slice(0, cut)) + redactor.push(line.slice(cut)) + redactor.end();
    expect({ cut, fragments: fragmentsIn(out) }).toEqual({ cut, fragments: [] });
    expect(out).toBe(`x ${HIDDEN} y\n`);
  }
});

test("an escaped JSON literal cut at any point of a stream is decoded and hidden whole", () => {
  const value = "synthetic-literal-välue";
  const upper = value
    .split("")
    .map((char) => `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`)
    .join("");
  const line = `t0001 log: {"big": 12345678901234567890123, "data": "${upper}"}\n`;
  for (let cut = 0; cut <= line.length; cut++) {
    const redactor = lineRedactor([value]);
    const out = redactor.push(line.slice(0, cut)) + redactor.push(line.slice(cut)) + redactor.end();
    expect({ cut, out }).toEqual({
      cut,
      out: `t0001 log: {"big": 12345678901234567890123, "data": "${HIDDEN}"}\n`,
    });
  }
});
