import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesRedactor, HIDDEN, maskText } from "../src/core/redaction/redact.ts";
import type { VocabularyBody } from "../src/core/events/vocabulary.ts";
import { openTerminals, type Terminals } from "../src/wire/acp/terminal.ts";

// A terminal's output is stored as base64 `terminal_chunk` events, which no text masker can read:
// handed values are hidden in its bytes before they are encoded, however the output is cut.

const SECRET = "ghp_7Qk2Vb9XrT4mLw8sZp3nYc6dHf1jEa5uGi0o";
const WIDE = "pässwört-🔑-kéy";

const through = (values: readonly string[], pieces: readonly Uint8Array[]): string => {
  const redactor = bytesRedactor(values);
  const out = [...pieces.map((piece) => redactor.push(piece)), redactor.end()];
  return Buffer.concat(out).toString("utf8");
};

test("a value cut between two chunks at every byte is hidden, multi-byte characters too", () => {
  for (const value of [SECRET, WIDE]) {
    const whole = Buffer.from(`before ${value} after\n`, "utf8");
    for (let cut = 0; cut <= whole.length; cut++) {
      const text = through([value], [whole.subarray(0, cut), whole.subarray(cut)]);
      expect(text).toBe(`before ${HIDDEN} after\n`);
    }
  }
});

test("a base64 copy of a value in free text is hidden at every byte alignment", () => {
  for (const prefix of ["", "a", "ab"]) {
    const encoded = Buffer.from(`${prefix}${SECRET}tail`).toString("base64");
    const text = `{"rawOutput":"${encoded}"}`;
    const masked = maskText([SECRET], text);
    const left = /"rawOutput":"([^"]*)"/.exec(masked)?.[1] ?? "";
    // What survives of the base64 decodes to the value's edges at most, never to the value.
    expect(masked.includes(HIDDEN)).toBe(true);
    expect(
      Buffer.from(left.replaceAll(HIDDEN, ""), "base64").toString("latin1").includes(SECRET),
    ).toBe(false);
  }
});

test("bytes that are not UTF-8 pass through unchanged around a hidden value", () => {
  const raw = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(SECRET), Buffer.from([0x80])]);
  const redactor = bytesRedactor([SECRET]);
  const out = Buffer.concat([redactor.push(raw), redactor.end()]);
  expect([...out]).toEqual([0xff, 0xfe, ...Buffer.from(HIDDEN), 0x80]);
});

let base: string | undefined;
let terminals: Terminals | undefined;
afterEach(async () => {
  await terminals?.close();
  terminals = undefined;
  if (base !== undefined) rmSync(base, { recursive: true, force: true });
  base = undefined;
});

// Runs `script` with the token handed and hidden; settles once the command has exited and
// every chunk its streams carried has been told.
const run = async (script: string, limit?: number) => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "terminal-mask-")));
  const told: VocabularyBody[] = [];
  const opened = openTerminals({
    roots: [base],
    cwd: base,
    env: { PATH: process.env["PATH"] ?? "", TOKEN: SECRET },
    hide: [SECRET],
    tell: (event) => told.push(event),
  });
  terminals = opened;
  const answer = await opened.create({
    sessionId: "s",
    command: "sh",
    args: ["-c", script],
    ...(limit === undefined ? {} : { outputByteLimit: limit }),
  });
  if (!("result" in answer)) throw new Error(JSON.stringify(answer));
  const terminalId = answer.result["terminalId"];
  await opened.wait({ sessionId: "s", terminalId }, new AbortController().signal);
  const kept = await opened.output({ sessionId: "s", terminalId });
  await opened.close();
  const decoded = Buffer.concat(
    told.flatMap((event) =>
      event.kind === "terminal_chunk" ? [Buffer.from(event.data, "base64")] : [],
    ),
  ).toString("latin1");
  const output = "result" in kept ? String(kept.result["output"]) : "";
  return { decoded, output };
};

test("a value printed last without a newline is hidden in the stored chunks", async () => {
  const { decoded } = await run('printf "%s" "$TOKEN"');
  expect(decoded).toBe(HIDDEN);
});

test("a value after a write larger than a pipe's buffer is hidden wherever the reads cut", async () => {
  // Filler ending 10 bytes short of three 64 KiB pipe reads, so the value straddles a read.
  const { decoded } = await run('head -c 196598 /dev/zero | tr "\\0" x; printf "%s\\n" "$TOKEN"');
  expect(decoded.endsWith(`x${HIDDEN}\n`)).toBe(true);
  expect(decoded.includes(SECRET)).toBe(false);
});

test("a value written in two pieces, read apart, is hidden", async () => {
  const half = SECRET.length / 2;
  const { decoded } = await run(
    `printf "%s" "${SECRET.slice(0, half)}"; sleep 0.3; printf "%s\\n" "${SECRET.slice(half)}"`,
  );
  expect(decoded).toBe(`${HIDDEN}\n`);
});

test("output ending in 8 or more characters of a value's start stores and answers the mark there, a shorter ending as written", async () => {
  const seen: Record<number, { decoded: string; output: string }> = {};
  for (const size of [7, 8, SECRET.length - 1]) {
    seen[size] = await run(`printf "%s" "end ${SECRET.slice(0, size)}"`);
    await terminals?.close();
    terminals = undefined;
    if (base !== undefined) rmSync(base, { recursive: true, force: true });
    base = undefined;
  }
  const short = `end ${SECRET.slice(0, 7)}`;
  expect(seen).toEqual({
    7: { decoded: short, output: short },
    8: { decoded: `end ${HIDDEN}`, output: `end ${HIDDEN}` },
    [SECRET.length - 1]: { decoded: `end ${HIDDEN}`, output: `end ${HIDDEN}` },
  });
});

test("the output kept under a byte limit never holds a value's raw tail", async () => {
  const { output, decoded } = await run('printf "%s" "$TOKEN"', 20);
  expect({ output, raw: decoded.includes(SECRET.slice(-12)) }).toEqual({
    output: HIDDEN.slice(-20),
    raw: false,
  });
});
