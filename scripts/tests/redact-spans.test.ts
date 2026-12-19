import { expect, test } from "bun:test";
import { HIDDEN, lineRedactor, maskText } from "../src/core/redaction/redact.ts";

// What is hidden is found against the text the child wrote, and only those characters change:
// a value reached by decoding (once, or twice for a field escaped outside any quotes) is hidden
// where its escaped spelling stands, a value inside another handed value is hidden with it as one
// run, and every character no value covers stays as written, escapes included. Each case is
// checked whole and through a stream cut at every point.

const atEveryCut = (values: readonly string[], text: string): string[] => {
  const outs: string[] = [];
  for (let cut = 0; cut <= text.length; cut++) {
    const redactor = lineRedactor(values);
    outs.push(redactor.push(text.slice(0, cut)) + redactor.push(text.slice(cut)) + redactor.end());
  }
  return [...new Set(outs)];
};

const TOKEN = "account&tenant9";
const SECRET = "account-secret-91";
const DOCUMENT = `{"auth":"Bearer\\/${SECRET}","tenant":"private-site-17"}`;

test("a JSON-escaped field written outside any quotes is hidden where two decodes would read it", () => {
  const body = `{"token":"${JSON.stringify(TOKEN).slice(1, -1).replaceAll("&", "\\u0026")}"}`;
  const line = `INFO body=${JSON.stringify(body).slice(1, -1)} source="worker"\n`;
  const field = (masked: string): unknown => {
    const escaped = masked.slice("INFO body=".length, masked.indexOf(" source="));
    return Reflect.get(Object(JSON.parse(JSON.parse(`"${escaped}"`))), "token");
  };

  const masked = maskText([TOKEN], line);

  expect(field(masked)).toBe(HIDDEN);
  expect(masked).toBe(`INFO body={\\"token\\":\\"${HIDDEN}\\"} source="worker"\n`);
  expect(atEveryCut([TOKEN], line)).toEqual([masked]);
});

test("a handed document holding another handed value is hidden whole, with no fragment of it", () => {
  const line = `INFO ${DOCUMENT}\n`;

  for (const values of [
    [DOCUMENT, SECRET],
    [SECRET, DOCUMENT],
  ]) {
    expect(maskText(values, line)).toBe(`INFO ${HIDDEN}\n`);
    expect(atEveryCut(values, line)).toEqual([`INFO ${HIDDEN}\n`]);
  }
});

test("text between quoted fields stays as written, escapes included, when a value beside it is hidden", () => {
  const diagnostic = `INFO "copy" src=C:\\u0061udit token=${SECRET} "ok"`;
  const masked = `INFO "copy" src=C:\\u0061udit token=${HIDDEN} "ok"`;

  expect(maskText([SECRET], `${diagnostic}\n`)).toBe(`${masked}\n`);
  expect(atEveryCut([SECRET], `${diagnostic}\n`)).toEqual([`${masked}\n`]);
  const record = `${JSON.stringify({ msg: diagnostic })}\n`;
  expect(maskText([SECRET], record)).toBe(`${JSON.stringify({ msg: masked })}\n`);
});

test("a value that runs over a newline is hidden whole wherever a stream is cut", () => {
  const value = "sample-one\nsample-two";

  expect(atEveryCut([value], `INFO ${value} ok\n`)).toEqual([`INFO ${HIDDEN} ok\n`]);
});

// A whole JSON line stays JSON: a value that reaches across a string, syntax and a number cannot
// be hidden inside tokens, so the whole line becomes the fixed safe record.
test("a value spanning a string, syntax and the number after it makes the line the safe record", () => {
  const value = 'token-value",98765432';
  for (const line of ['["token-value",98765432,"safe"]', '["t\\u006fken-value",98765432,"safe"]']) {
    const masked = maskText([value], line);

    expect({ line, parsed: JSON.parse(masked) as unknown }).toEqual({
      line,
      parsed: [null],
    });
  }
});

// A value that reaches past a string's content in a JSON document written inside a string makes
// that document the safe record; the line around it stays JSON.
test("a number holding a value inside a JSON document written as a string makes that document the safe record", () => {
  const line = JSON.stringify({ doc: JSON.stringify({ n: 123456789, ok: true }) });

  const outer: unknown = JSON.parse(maskText(["12345678"], line));
  const doc = Reflect.get(Object(outer), "doc");

  expect(typeof doc).toBe("string");
  expect(JSON.parse(String(doc))).toEqual([null]);
});

test("a value escaped in part and running over a newline is hidden directly and at every cut", () => {
  const value = "sample-one\nsample-two";
  const line = "INFO sample-\\u006fne\nsample-tw\\u006f ok\n";

  expect(maskText([value], line)).toBe(`INFO ${HIDDEN} ok\n`);
  expect(atEveryCut([value], line)).toEqual([`INFO ${HIDDEN} ok\n`]);
});

test("a number equal to the value inside a JSON document written as a string makes that document the safe record", () => {
  const line = JSON.stringify({ doc: JSON.stringify({ n: 123456789, ok: true }) });

  const doc = Reflect.get(Object(JSON.parse(maskText(["123456789"], line))), "doc");

  expect(JSON.parse(String(doc))).toEqual([null]);
});

test("a JSON array written as a string with no escapes is read as JSON there", () => {
  const line = JSON.stringify({ list: "[123456789,5]" });

  const list = Reflect.get(Object(JSON.parse(maskText(["123456789"], line))), "list");

  expect(JSON.parse(String(list))).toEqual([null]);
});

test("a value that starts inside an escape is hidden with the whole escape, and the line stays JSON", () => {
  const line = '{"a":"x\\nsecret-tail-77","b":"keep\\u0061"}';

  const masked = maskText(["nsecret-tail-77"], line);

  expect(JSON.parse(masked)).toEqual({ a: `x${HIDDEN}`, b: "keepa" });
  expect(masked).toContain('"b":"keep\\u0061"');
});

// Every exact spelling of a value that a masker finds is gone from what it gives back.
test("no exact spelling of a value survives masking, raw or JSON-escaped", () => {
  const cases: readonly (readonly [string, string])[] = [
    ['token-value",98765432', '["token-value",98765432,"safe"]'],
    [SECRET, `INFO "copy" src=C:\\u0061udit token=${SECRET} "ok"`],
    [DOCUMENT, `INFO ${DOCUMENT}`],
    ["sample-one\nsample-two", "INFO sample-one\nsample-two ok"],
  ];
  for (const [value, line] of cases) {
    const masked = maskText([value], `${line}\n`);
    const spellings = [value, JSON.stringify(value).slice(1, -1)];

    expect({ line, left: spellings.filter((each) => masked.includes(each)) }).toEqual({
      line,
      left: [],
    });
  }
});

// Wherever a value stands in a JSON line, the line it is masked in is still JSON and the value is
// gone from it: every window of the line that admission lets through is tried as the value.
const PLACES = [
  '{"alpha": "abc-value-xyz", "list": [12345, 6789, "zz-top"], "on": true, "z": null}',
  JSON.stringify({ doc: JSON.stringify({ k: "inner-value-x", n: [1234567, "tail-end"] }) }),
  '{   "alpha"   :   "abc-value"   ,   "n"   :   [   12345   ,   "zz"   ]   ,   "on"   :   true   }',
  JSON.stringify({ doc: '{   "k"   :   "inner-v"   ,   "n"   :   [   1234567   ]   }' }),
];

test("every placement of a value in a JSON line leaves valid JSON without the value", () => {
  for (const line of PLACES) {
    for (let size = 8; size <= 24; size++) {
      for (let start = 0; start + size <= line.length; start++) {
        const value = line.slice(start, start + size);
        if (/^[\s,:[\]{}]+$/.test(value) || value.includes(HIDDEN)) continue;
        const masked = maskText([value], line);
        let parsed = true;
        try {
          JSON.parse(masked);
        } catch {
          parsed = false;
        }

        expect({ value, parsed, gone: !masked.includes(value) }).toEqual({
          value,
          parsed: true,
          gone: true,
        });
      }
    }
  }
});
