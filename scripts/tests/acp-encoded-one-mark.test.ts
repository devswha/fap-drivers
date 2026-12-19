import { expect, test } from "bun:test";
import { bytesRedactor, HIDDEN } from "../src/core/redaction/redact.ts";
import { acpEncoded } from "../src/wire/acp/encoded.ts";

// One handed value is one mark in a terminal's stored output, however a flush cuts it: the
// flush writes the mark for the value's start, and the rest that completes it in the next chunk
// is covered by that mark (sisyphuslabs/omo-harness-skill#244). Over every cut of the output and every flush point of either
// protocol version.

const SETS: readonly (readonly string[])[] = [
  ["connect-handed-secret-9f3a7c21"],
  ["s3cr3t-db-pass-91", "postgres://app:s3cr3t-db-pass-91@db.internal:5432/appdb"],
  ["AKIAEXAMPLEKEYID0042", "AKIAEXAMPLEKEYID0042:wJalr-secret-part-0042"],
  ["shared-prefix-alpha-0001", "shared-prefix-omega-0002"],
];

const update = (body: object) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s", update: body },
  });
const chunk = (bytes: Buffer) =>
  update({
    sessionUpdate: "terminal_output_chunk",
    terminalId: "t",
    data: bytes.toString("base64"),
  });
const EXIT = update({
  sessionUpdate: "terminal_update",
  terminalId: "t",
  exitStatus: { exitCode: 0 },
});

const terminalText = (lines: readonly string[]): string =>
  Buffer.concat(
    lines
      .flatMap((line) => line.split("\n"))
      .flatMap((line) => {
        const found =
          /"sessionUpdate":"terminal_output_chunk","terminalId":"t","data":"([^"]*)"/.exec(
            line,
          )?.[1];
        return found === undefined ? [] : [Buffer.from(found, "base64")];
      }),
  ).toString("latin1");

type Encoder = ReturnType<typeof acpEncoded>;
// A flush point, and whether the terminal's output goes on after it: a terminal's own exit and
// the end of the child's output close it, so nothing of it follows.
type Point = { readonly lines: (encoder: Encoder) => string[]; readonly closes: boolean };
const EXITS: Point = { lines: (encoder) => [encoder.line(EXIT)], closes: true };
const TURN_END: Point = { lines: (encoder) => [encoder.flush()], closes: false };
const OUTPUT_END: Point = { lines: (encoder) => [encoder.end()], closes: true };
const VERSIONS: Readonly<Record<string, Readonly<Record<string, Point>>>> = {
  v1: {
    "its own exit": EXITS,
    "a stopReason reply": {
      lines: (encoder) => [
        encoder.line(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } })),
      ],
      closes: false,
    },
    "the driver's turn end": TURN_END,
    "the end of output": OUTPUT_END,
  },
  v2: {
    "its own exit": EXITS,
    "the driver's turn end": TURN_END,
    "the next prompt": {
      lines: (encoder) => {
        encoder.turn();
        return [encoder.line(update({ sessionUpdate: "state_update", state: "running" }))];
      },
      closes: false,
    },
    "the end of output": OUTPUT_END,
  },
};

// What masking the output at once stores, its held end written as the mark.
const once = (values: readonly string[], bytes: Buffer): string => {
  const redactor = bytesRedactor(values);
  return Buffer.concat([redactor.push(bytes), redactor.close()]).toString("latin1");
};

test("one value is one mark at every cut and every flush point, on v1 and v2", () => {
  const wrong: string[] = [];
  for (const [version, points] of Object.entries(VERSIONS))
    for (const [name, point] of Object.entries(points))
      for (const values of SETS) {
        // Framed by characters outside base64's alphabet, which begin no form a flush could mark.
        const output = Buffer.from(`>> ${values.at(-1) ?? ""} ;;\n`);
        for (let cut = 0; cut <= output.length; cut++) {
          const encoder = acpEncoded(values);
          const head = output.subarray(0, cut);
          const lines = [encoder.line(chunk(head)), ...point.lines(encoder)];
          if (!point.closes) lines.push(encoder.line(chunk(output.subarray(cut))), encoder.end());
          const want = point.closes ? once(values, head) : once(values, output);
          const text = terminalText(lines);
          const marks = text.split(HIDDEN).length - 1;
          if (text !== want || marks > 1)
            wrong.push(`${version} ${name} ${values.at(-1)} cut ${cut}: ${JSON.stringify(text)}`);
        }
      }
  expect(wrong).toEqual([]);
});
