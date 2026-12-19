import { expect, test } from "bun:test";
import { lineRedactor, maskText } from "../src/core/redaction/redact.ts";

// A line keeps the terminator it came with: the CR of a real CRLF stays outside whatever masking
// writes, whether or not a value's match reaches into it, unless the match is that CR alone. A CR
// anywhere else (mid-line, or last with no newline after it) is part of the line. Batch and
// stream write the same.

const streamed = (values: readonly string[], text: string): string => {
  const redactor = lineRedactor(values);
  return redactor.push(text) + redactor.end();
};

const CASES: readonly (readonly [string, string, string])[] = [
  // A value ending in the CR of a CRLF.
  ["12345678\r", "12345678\r\n", "[null]\r\n"],
  ["12345678\r", "12345678\r\nnext", "[null]\r\nnext"],
  ["abcd1234\r", "say abcd1234\r\n", "say <handed value>\r\n"],
  // The value is the CR itself: it cannot stay.
  ["\r", "1\r\n", "[null]\n"],
  // A value across the CRLF is hidden as it stands.
  ["8\r\n1", "12345678\r\n12", "1234567<handed value>2"],
  // A CR mid-line is the line's own.
  ["abcd", "1 abcd\rx\r\n", "1 <handed value>\rx\r\n"],
  ['\r"abcd', '[1,\r"abcd1234"]\r\n', "[null]\r\n"],
  // A bare CR at the end of the text is no terminator: nothing of it stays.
  ["12345678\r", "12345678\r", "[null]"],
  ["12345678", "12345678\r", "[null]"],
];

test.each(CASES)("value %j in %j gives %j, batch and stream", (value, text, expected) => {
  expect(maskText([value], text)).toBe(expected);
  expect(streamed([value], text)).toBe(expected);
});
