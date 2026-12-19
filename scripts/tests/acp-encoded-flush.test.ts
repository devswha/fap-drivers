import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesRedactor, HIDDEN } from "../src/core/redaction/redact.ts";
import type { VocabularyBody } from "../src/core/events/vocabulary.ts";
import { acpEncoded } from "../src/wire/acp/encoded.ts";
import { openTerminals } from "../src/wire/acp/terminal.ts";

// A terminal's held bytes, flushed at any point, never show any part of a handed value, also
// when one value holds another, two share a start, or one begins another: at every cut and every
// flush point, the stored output shows no longer run of a value's characters than masking the
// whole stream at once would.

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

// The longest run of any value's characters `text` shows in clear (a mark shows none).
const longestRun = (values: readonly string[], text: string): number => {
  const clear = text.replaceAll(HIDDEN, "\u0000");
  let best = 0;
  for (const value of values)
    for (let start = 0; start < value.length; start++)
      for (let end = value.length; end > start + best; end--)
        if (clear.includes(value.slice(start, end))) best = end - start;
  return best;
};

// What masking the whole stream at once stores: nothing held is ever shown.
const whole = (values: readonly string[], bytes: Buffer): string => {
  const redactor = bytesRedactor(values);
  return Buffer.concat([redactor.push(bytes), redactor.close()]).toString("latin1");
};

type Point = (encoder: ReturnType<typeof acpEncoded>) => string[];
const POINTS: Readonly<Record<string, Point>> = {
  "its own exit": (encoder) => [encoder.line(EXIT)],
  "a stopReason reply": (encoder) => [
    encoder.line(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } })),
  ],
  "the driver's turn end": (encoder) => [encoder.flush()],
  "the next prompt": (encoder) => {
    encoder.turn();
    return [encoder.line(update({ sessionUpdate: "state_update", state: "running" }))];
  },
};

test("a flush at any point between two chunks shows no more of any value than masking the whole stream, at every cut", () => {
  const worse: string[] = [];
  for (const values of SETS) {
    const output = Buffer.from(`SETTING=${values.at(-1) ?? ""} ok\n`);
    const bound = longestRun(values, whole(values, output));
    for (const [name, point] of Object.entries(POINTS))
      for (let cut = 0; cut <= output.length; cut++) {
        const encoder = acpEncoded(values);
        const lines = [
          encoder.line(chunk(output.subarray(0, cut))),
          ...point(encoder),
          encoder.line(chunk(output.subarray(cut))),
          encoder.line(EXIT),
        ];
        const run = longestRun(values, terminalText(lines));
        if (run > bound) worse.push(`${values.at(-1)} at ${name}, cut ${cut}: ${run} > ${bound}`);
      }
  }
  expect(worse).toEqual([]);
});

test("output that ends inside a value is stored with the mark at the end of the output, at every cut", () => {
  const worse: string[] = [];
  for (const values of SETS) {
    const outer = values.at(-1) ?? "";
    for (let end = 1; end < outer.length; end++) {
      const output = Buffer.from(`SETTING=${outer.slice(0, end)}`);
      const encoder = acpEncoded(values);
      const text = terminalText([encoder.line(chunk(output)), encoder.end()]);
      if (longestRun(values, text) > longestRun(values, whole(values, output)))
        worse.push(`${outer} ended at ${end}`);
    }
  }
  expect(worse).toEqual([]);
});

test("held bytes flushed again add nothing: a value's head flushed at every later point is one mark", () => {
  const values = SETS[0] ?? [];
  const output = Buffer.from(`KEY=${(values[0] ?? "").slice(0, 7)}`);
  const encoder = acpEncoded(values);
  const lines = [
    encoder.line(chunk(output)),
    ...(POINTS["the driver's turn end"]?.(encoder) ?? []),
    ...Object.values(POINTS).flatMap((point) => point(encoder)),
    encoder.end(),
  ];
  expect(terminalText(lines)).toBe(`KEY=${HIDDEN}`);
});

test("v1: a host-run terminal whose output ends inside a nested value stores the mark, not its head", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "encoded-flush-")));
  try {
    const seen: string[] = [];
    for (const values of SETS.slice(1)) {
      const told: VocabularyBody[] = [];
      const terminals = openTerminals({
        roots: [base],
        cwd: base,
        env: { PATH: process.env["PATH"] ?? "" },
        hide: values,
        tell: (event) => told.push(event),
      });
      const outer = values.at(-1) ?? "";
      const printed = `SETTING=${outer.slice(0, outer.length - 3)}`;
      const answer = await terminals.create({
        sessionId: "s",
        command: "printf",
        args: ["%s", printed],
      });
      if (!("result" in answer)) throw new Error(JSON.stringify(answer));
      await terminals.wait(
        { sessionId: "s", terminalId: answer.result["terminalId"] },
        new AbortController().signal,
      );
      await terminals.close();
      const text = Buffer.concat(
        told.flatMap((event) =>
          event.kind === "terminal_chunk" ? [Buffer.from(event.data, "base64")] : [],
        ),
      ).toString("latin1");
      seen.push(text);
    }
    expect(seen).toEqual(SETS.slice(1).map(() => `SETTING=${HIDDEN}`));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
