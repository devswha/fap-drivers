// Shapes a child writes a value in that only a JSON reader gives back, each on stdout and stderr:
// a log line with a JSON payload after a prefix whose string escapes come from another writer
// (every character as an upper-case \uXXXX; Go's \u0026 for "&"; PHP's \/ for "/"), an indented
// multi-line JSON document, a whole JSON line with a big integer and spacing JSON.stringify
// would not keep, and a JSON body escaped once more and written outside any quotes (two decodes
// read it).

const upper = (value: string): string =>
  value
    .split("")
    .map((char) => `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`)
    .join("");

const go = (value: string): string => JSON.stringify(value).slice(1, -1).replaceAll("&", "\\u0026");

const php = (value: string): string =>
  JSON.stringify(value)
    .slice(1, -1)
    .replaceAll("/", "\\/")
    .replace(/[\u007f-\uffff]/g, (char) => upper(char));

export const BIG = "12345678901234567890123";

export const ESCAPE_SHAPES = {
  upper: {
    value: "synthetic-upper-value-5e1",
    lines: (tag: string, value: string) => [`${tag} log: {"data":"${upper(value)}"}`],
  },
  go: {
    value: "synthetic-go&value&2b",
    lines: (tag: string, value: string) => [`${tag} log: {"data":"${go(value)}"}`],
  },
  php: {
    value: "synthetic/php/välue-3d",
    lines: (tag: string, value: string) => [`${tag} log: {"data":"${php(value)}"}`],
  },
  indented: {
    value: "synthetic/indented-välue",
    lines: (tag: string, value: string) => [
      "{",
      `  "tag": "${tag}",`,
      `  "data": "${php(value)}"`,
      "}",
    ],
  },
  bare: {
    value: "synthetic-bare&value&4c",
    lines: (tag: string, value: string) => [
      `${tag} log: body=${JSON.stringify(`{"token":"${go(value)}"}`).slice(1, -1)} source="worker"`,
    ],
  },
  bigint: {
    value: "synthetic-bigint-value-6a",
    lines: (tag: string, value: string) => [
      `{"type": "note", "tag": "${tag}", "big": ${BIG}, "data": "${value}"}`,
    ],
  },
} as const;

export type EscapeShape = keyof typeof ESCAPE_SHAPES;

const isShape = (shape: string): shape is EscapeShape => Object.hasOwn(ESCAPE_SHAPES, shape);

export const writeEscaped = (shape: string, tag: string, value: string): boolean => {
  if (!isShape(shape)) return false;
  const text = ESCAPE_SHAPES[shape].lines(tag, value).join("\n");
  process.stdout.write(`${text}\n`);
  process.stderr.write(`${text}\n`);
  return true;
};
