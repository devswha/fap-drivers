import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesRedactor, HIDDEN, lineRedactor } from "../src/core/redaction/redact.ts";
import type { VocabularyBody } from "../src/core/events/vocabulary.ts";
import { acpEncoded } from "../src/wire/acp/encoded.ts";
import { openTerminals } from "../src/wire/acp/terminal.ts";
import { acpEncoded1151312 } from "./support/encoded-1151312.ts";

// A masking change may never mask less than sisyphuslabs/omo-harness-skill#222 did (1151312), and ordinary output must be
// stored byte for byte whatever its cuts.

const SECRET = "tok>>>???>>>???-sk-live-51NzQe8RtYw3Ui";
// A token written only in base64's characters: broken by white space, it still reads as base64.
const TOKEN = "ghp_R8tYw3Ui51NzQe8RtYw3UiAbCdEf0123";
const groups = (text: string, every: number, by: string): string =>
  (text.match(new RegExp(`.{1,${every}}`, "gsu")) ?? []).join(by);

const STYLES: readonly ((bytes: Buffer) => string)[] = (["base64", "base64url"] as const).flatMap(
  (alphabet) =>
    [true, false].flatMap((padded) => {
      const plain = (bytes: Buffer) => {
        const text = bytes.toString(alphabet).replace(/=+$/, "");
        return padded ? text.padEnd(Math.ceil(text.length / 4) * 4, "=") : text;
      };
      return [
        (text: string) => text,
        (text: string) => groups(text, 64, "\n"),
        (text: string) => groups(text, 76, "\r\n"),
        (text: string) => groups(text, 4, " "),
        (text: string) => groups(text, 8, "\u0085"),
        (text: string) => groups(text, 8, "\u00a0"),
      ].map((shape) => (bytes: Buffer) => shape(plain(bytes)));
    }),
);

// Plain text forms a field may hold: the value as written, broken by white space, between words.
const textsOf = (value: string): readonly string[] => [
  `k=${value};`,
  groups(value, 7, " "),
  groups(value, 9, "\n"),
  `a ${groups(value, 5, "\u0085")} b`,
  "test data",
  "deadbeef00112233",
];
const TEXTS = textsOf(SECRET);

const update = (body: object) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s", update: body },
  });
const FIELDS: readonly ((data: string) => object)[] = [
  (data) => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "image", mimeType: "image/png", data },
  }),
  (data) => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "audio", mimeType: "audio/wav", data },
  }),
  (data) => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "resource", resource: { uri: "file:///x", blob: data } },
  }),
  (data) => ({ sessionUpdate: "terminal_output_chunk", terminalId: "t", data }),
  (data) => ({ sessionUpdate: "terminal_update", terminalId: "t", output: { data } }),
];

type Rewrite = (hide: readonly string[]) => (line: string) => string;
// The runner's two passes over one stdout line.
const stored = (encoded: Rewrite, line: string, value = SECRET): string => {
  const text = lineRedactor([value]);
  return text.push(`${encoded([value])(line)}\n`) + text.end();
};

// Whether a lenient reader recovers the value from stored text: as written, with white space
// dropped, or from any string field decoded in either alphabet.
const leaks = (out: string, value = SECRET): boolean => {
  const joined = out
    .replace(/[\s\u0085\u200b-\u200d\u2060]/gu, "")
    .replaceAll("\\n", "")
    .replaceAll("\\r", "")
    .replaceAll("\\u0085", "");
  if (joined.includes(value)) return true;
  return [...out.matchAll(/"(?:data|blob)":"((?:[^"\\]|\\.)*)"/g)].some((match) => {
    const field: unknown = JSON.parse(`"${match[1] ?? ""}"`);
    const chars =
      typeof field === "string" ? field.replace(/[\s\u0085\u200b-\u200d\u2060]/gu, "") : "";
    return (["base64", "base64url"] as const).some((alphabet) =>
      Buffer.from(chars, alphabet).toString("latin1").includes(value),
    );
  });
};

// The first character of every form the masker looks for (the value, and its base64 run at each
// byte alignment): printable bytes avoiding them end no field in a possible start of a value, so a
// value-free field is never held back.
const STARTS = new Set(
  [
    SECRET,
    ...[0, 1, 2].map((shift) => {
      const text = Buffer.concat([Buffer.alloc(shift), Buffer.from(SECRET)]).toString("base64");
      return text.slice(Math.ceil((8 * shift) / 6));
    }),
  ].map((form) => form.charCodeAt(0)),
);
const random = (size: number): Buffer =>
  Buffer.from(
    Array.from({ length: size }, () => {
      const byte = 32 + Math.floor(Math.random() * 90);
      return STARTS.has(byte) ? 0x7e : byte;
    }),
  );

test("nothing sisyphuslabs/omo-harness-skill#222 (1151312) masked is stored unmasked now, over every style, text form and field", () => {
  const regressed: string[] = [];
  for (const value of [SECRET, TOKEN]) {
    const cases: string[] = [];
    for (let round = 0; round < 6; round++) {
      const offset = Math.floor(Math.random() * 90);
      const bytes = Buffer.concat([random(offset), Buffer.from(value), random(30)]);
      cases.push(...STYLES.map((style) => style(bytes)), ...textsOf(value));
    }
    for (const body of FIELDS)
      for (const data of cases) {
        const line = update(body(data));
        if (
          !leaks(stored(acpEncoded1151312, line, value), value) &&
          leaks(
            stored((h) => acpEncoded(h).line, line, value),
            value,
          )
        )
          regressed.push(JSON.stringify(data).slice(0, 60));
      }
  }
  expect([...new Set(regressed)]).toEqual([]);
});

test("a value written as text with white space inside it, in any decoded field, is masked", () => {
  const leaked = FIELDS.flatMap((body) =>
    TEXTS.slice(1, 4).filter((data) =>
      leaks(stored((h) => acpEncoded(h).line, update(body(data)))),
    ),
  );
  expect(leaked).toEqual([]);
});

test("a field with no handed value is stored exactly as written, in every field and style", () => {
  const changed: string[] = [];
  for (const [at, body] of FIELDS.entries())
    for (const style of STYLES)
      for (const data of [style(random(70)), ...TEXTS.slice(4), style(Buffer.from(TEXT))]) {
        const line = update(body(data));
        if (stored((h) => acpEncoded(h).line, line) !== `${line}\n`)
          changed.push(`field ${at}: ${JSON.stringify(data).slice(0, 40)}`);
      }
  expect(changed).toEqual([]);
});

// A value that begins as the text ends: the redactor holds the tail back until it is decided.
const HELD = ["ta-secret-value-0001"];
// Its cuts fall inside "ta" (the start of HELD's value), but it ends in no value's start.
const TEXT = "test data\nmore of the output, all done\n";

test("v2: a terminal's ordinary output cut at every byte is stored byte for byte", () => {
  const whole = Buffer.from(TEXT);
  const chunk = (bytes: Buffer) =>
    update({
      sessionUpdate: "terminal_output_chunk",
      terminalId: "t",
      data: bytes.toString("base64"),
    });
  const exit = update({
    sessionUpdate: "terminal_update",
    terminalId: "t",
    exitStatus: { exitCode: 0 },
  });
  const wrong: number[] = [];
  for (let cut = 0; cut <= whole.length; cut++) {
    const rewrite = acpEncoded(HELD).line;
    const lines = [chunk(whole.subarray(0, cut)), chunk(whole.subarray(cut)), exit]
      .map(rewrite)
      .join("\n")
      .split("\n");
    const bytes = Buffer.concat(
      lines.flatMap((line) => {
        const data = /"sessionUpdate":"terminal_output_chunk"[^}]*"data":"([^"]*)"/.exec(line)?.[1];
        return data === undefined ? [] : [Buffer.from(data, "base64")];
      }),
    );
    if (!bytes.equals(whole)) wrong.push(cut);
  }
  expect(wrong).toEqual([]);
});

const chunk = (id: string, bytes: Buffer) =>
  update({
    sessionUpdate: "terminal_output_chunk",
    terminalId: id,
    data: bytes.toString("base64"),
  });
const exitOf = (id: string) =>
  update({ sessionUpdate: "terminal_update", terminalId: id, exitStatus: { exitCode: 0 } });
// Every terminal chunk the lines hold, in order, as bytes.
const terminalBytes = (lines: readonly string[], id = "t"): Buffer =>
  Buffer.concat(
    lines
      .flatMap((line) => line.split("\n"))
      .flatMap((line) => {
        const found = new RegExp(
          `"sessionUpdate":"terminal_output_chunk","terminalId":"${id}","data":"([^"]*)"`,
        ).exec(line)?.[1];
        return found === undefined ? [] : [Buffer.from(found, "base64")];
      }),
  );

// Output ending in the first characters of HELD's value, so the masker holds them back; flushed,
// those characters are written as the mark.
const TAIL = Buffer.from("test ta-se");

test("held bytes go out once, before the frame, when the turn's reply carries its stopReason or their terminal exits", () => {
  const ends = {
    stopReason: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } }),
    exit: exitOf("t"),
  };
  const seen = Object.entries(ends).map(([name, end]) => {
    const rewrite = acpEncoded(HELD).line;
    const first = rewrite(chunk("t", TAIL));
    const ended = rewrite(end).split("\n");
    const rest = [rewrite(chunk("t", Buffer.from("x\n"))), rewrite(exitOf("t"))];
    return {
      name,
      heldBack: terminalBytes([first]).length < TAIL.length,
      frameLast: ended.at(-1) === end,
      bytes: terminalBytes([first, ...ended, ...rest]).toString(),
    };
  });
  expect(seen).toEqual(
    Object.keys(ends).map((name) => ({
      name,
      heldBack: true,
      frameLast: true,
      bytes: `test ${HIDDEN}x\n`,
    })),
  );
});

test("v2: output ending in the start of a handed value is stored with the mark for that start, at every cut", () => {
  const whole = Buffer.from("test data\nending in ta");
  const wrong: number[] = [];
  for (let cut = 0; cut <= whole.length; cut++) {
    const rewrite = acpEncoded(HELD).line;
    const lines = [
      chunk("t", whole.subarray(0, cut)),
      chunk("t", whole.subarray(cut)),
      exitOf("t"),
    ].map(rewrite);
    if (terminalBytes(lines).toString() !== `test data\nending in ${HIDDEN}`) wrong.push(cut);
  }
  expect(wrong).toEqual([]);
});

test("a flush gives out held bytes that begin no handed value as written", () => {
  const rewrite = acpEncoded(["zz-other-value-0001"]).line;
  expect(
    terminalBytes([rewrite(chunk("t", Buffer.from("plain z"))), rewrite(exitOf("t"))]).toString(),
  ).toBe(`plain ${HIDDEN}`);
  const encoder = acpEncoded(HELD);
  const out = [encoder.line(chunk("t", Buffer.from("no start here\n"))), encoder.line(exitOf("t"))];
  expect(terminalBytes(out).toString()).toBe("no start here\n");
});

test("v2: a new turn's prompt and the end of the output flush held bytes, masked, before the next line", () => {
  const encoder = acpEncoded([VALUE]);
  const first = encoder.line(chunk("t", Buffer.from(`KEY=${VALUE.slice(0, 12)}`)));
  const idle = encoder.line(update({ sessionUpdate: "state_update", state: "idle" }));
  encoder.turn();
  const next = encoder
    .line(update({ sessionUpdate: "state_update", state: "running" }))
    .split("\n");
  const second = encoder.line(chunk("t", Buffer.from(`x=${VALUE.slice(0, 5)}`)));
  const ended = encoder.end();
  expect({
    beforeTurn: terminalBytes([first, idle]).toString(),
    flushFirst: next.length === 2 && terminalBytes([next[0] ?? ""]).toString() === HIDDEN,
    all: terminalBytes([first, idle, ...next, second, ended]).toString(),
  }).toEqual({ beforeTurn: "KEY=", flushFirst: true, all: `KEY=${HIDDEN}x=${HIDDEN}` });
});

test("v2: a terminal_update's output snapshot is decoded and masked, in any style", () => {
  const bytes = Buffer.concat([Buffer.from("snap "), Buffer.from(SECRET), Buffer.from(" end")]);
  const leaked = STYLES.filter((style) => {
    const line = update({
      sessionUpdate: "terminal_update",
      terminalId: "t",
      output: { data: style(bytes) },
    });
    return leaks(stored((h) => acpEncoded(h).line, line));
  });
  expect(leaked.length).toBe(0);
});

test("a value cut by the driver's turn-end flush is never shown, at every cut", () => {
  const whole = Buffer.from(`KEY=${VALUE} done\n`);
  const shown: number[] = [];
  for (let cut = 0; cut <= whole.length; cut++) {
    const encoder = acpEncoded([VALUE]);
    const first = encoder.line(chunk("t", whole.subarray(0, cut)));
    const flushed = encoder.flush();
    const second = encoder.line(chunk("t", whole.subarray(cut)));
    const text = terminalBytes([first, flushed, second, encoder.end()]).toString();
    // No piece of the value in clear: every character of it is under a mark.
    if (text.replaceAll(HIDDEN, "").includes(VALUE.slice(0, 2))) shown.push(cut);
  }
  expect(shown).toEqual([]);
});

// The value a terminal prints in two chunks, and the frames that may come between them mid-turn.
const VALUE = "connect-handed-secret-9f3a7c21";
const OUTPUT = Buffer.from(`KEY=${VALUE} done\n`);
const BETWEEN: Readonly<Record<string, string>> = {
  steer: JSON.stringify({ jsonrpc: "2.0", id: 7, result: {} }),
  error: JSON.stringify({ jsonrpc: "2.0", id: 8, error: { code: -32603, message: "no" } }),
  idle: update({ sessionUpdate: "state_update", state: "idle" }),
  "another terminal's exit": exitOf("u"),
  "a stopReason that is not a string": JSON.stringify({
    jsonrpc: "2.0",
    id: 9,
    result: { stopReason: 5 },
  }),
  "a terminal_update without an exit status": update({
    sessionUpdate: "terminal_update",
    terminalId: "t",
    command: "x",
  }),
};

test("a frame that does not end the terminal (a steer's reply, an error reply, idle, another terminal's exit, a non-string stopReason, an update without exit status) between two chunks flushes nothing, at every cut", () => {
  const changed: string[] = [];
  for (const [name, frame] of Object.entries(BETWEEN))
    for (let cut = 0; cut <= OUTPUT.length; cut++) {
      const run = (between: readonly string[]) => {
        const rewrite = acpEncoded([VALUE]).line;
        const lines = [
          chunk("t", OUTPUT.subarray(0, cut)),
          ...between,
          chunk("t", OUTPUT.subarray(cut)),
          exitOf("t"),
        ].map(rewrite);
        return terminalBytes(lines);
      };
      const kept = run([frame]);
      if (!kept.equals(run([])) || kept.includes(VALUE)) changed.push(`${name} at ${cut}`);
    }
  expect(changed).toEqual([]);
});

test("a value cut between the held tail its terminal's exit flushes and a later chunk is masked, at every cut", () => {
  const joined: number[] = [];
  for (let cut = 0; cut <= OUTPUT.length; cut++) {
    const rewrite = acpEncoded([VALUE]).line;
    const lines = [
      chunk("t", OUTPUT.subarray(0, cut)),
      exitOf("t"),
      chunk("t", OUTPUT.subarray(cut)),
      exitOf("t"),
    ].map(rewrite);
    if (terminalBytes(lines).includes(VALUE)) joined.push(cut);
  }
  expect(joined).toEqual([]);
});

test("a value whole in the held tail is masked when its terminal's exit flushes it", () => {
  const rewrite = acpEncoded([VALUE]).line;
  const lines = [rewrite(chunk("t", Buffer.from(`KEY=${VALUE}`))), rewrite(exitOf("t"))];
  const bytes = terminalBytes(lines);
  expect({ hidden: !bytes.includes(VALUE), start: bytes.subarray(0, 4).toString() }).toEqual({
    hidden: true,
    start: "KEY=",
  });
});

test("v1: a host-run terminal's ordinary output cut at every byte is stored byte for byte", async () => {
  const whole = Buffer.from(TEXT);
  for (let cut = 0; cut <= whole.length; cut++) {
    const redactor = bytesRedactor(HELD);
    const out = Buffer.concat([
      redactor.push(whole.subarray(0, cut)),
      redactor.push(whole.subarray(cut)),
      redactor.end(),
    ]);
    expect(out.equals(whole)).toBe(true);
  }
  const base = realpathSync(mkdtempSync(join(tmpdir(), "regression-")));
  const told: VocabularyBody[] = [];
  const terminals = openTerminals({
    roots: [base],
    cwd: base,
    env: { PATH: process.env["PATH"] ?? "" },
    hide: HELD,
    tell: (event) => told.push(event),
  });
  try {
    const answer = await terminals.create({
      sessionId: "s",
      command: "printf",
      args: ["%s", TEXT],
    });
    if (!("result" in answer)) throw new Error(JSON.stringify(answer));
    await terminals.wait(
      { sessionId: "s", terminalId: answer.result["terminalId"] },
      new AbortController().signal,
    );
    await terminals.close();
    const bytes = Buffer.concat(
      told.flatMap((event) =>
        event.kind === "terminal_chunk" ? [Buffer.from(event.data, "base64")] : [],
      ),
    );
    expect(bytes.toString()).toBe(TEXT);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
