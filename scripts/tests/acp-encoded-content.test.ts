import { expect, test } from "bun:test";
import { isRecord } from "../src/core/disk/files.ts";
import { bytesRedactor, HIDDEN } from "../src/core/redaction/redact.ts";
import { acpEncoded } from "../src/wire/acp/encoded.ts";

// A base64 field masked on its own (a resource `blob`, a v2 terminal output snapshot) that ends
// inside a handed value stores the mark once at least 8 of the value's characters are held,
// whatever bytes come before them; an image's or audio's `data` is binary, its end stored as
// written. Every whole value is masked (sisyphuslabs/omo-harness-skill#244).

const VALUE = "connect-handed-secret-9f3a7c21";

const update = (body: object) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s", update: body },
  });

// The string at `path` in a parsed frame.
const fieldAt = (value: unknown, ...path: readonly string[]): string => {
  const [key, ...rest] = path;
  if (key === undefined) return typeof value === "string" ? value : "";
  return isRecord(value) ? fieldAt(value[key], ...rest) : "";
};

type Field = { readonly make: (data: string) => object; readonly path: readonly string[] };
const BLOB: Field = {
  make: (data) => ({
    sessionUpdate: "agent_message_chunk",
    content: { type: "resource", resource: { uri: "file:///app/.env", blob: data } },
  }),
  path: ["content", "resource", "blob"],
};
const SNAPSHOT: Field = {
  make: (data) => ({ sessionUpdate: "terminal_update", terminalId: "t", output: { data } }),
  path: ["output", "data"],
};
const media = (type: "image" | "audio"): Field => ({
  make: (data) => ({
    sessionUpdate: "agent_message_chunk",
    content: { type, mimeType: type === "image" ? "image/png" : "audio/wav", data },
  }),
  path: ["content", "data"],
});
const TEXT_FIELDS = { "resource blob": BLOB, "output snapshot": SNAPSHOT };
const MEDIA_FIELDS = { "image data": media("image"), "audio data": media("audio") };

// The field's bytes as the encoder stores them.
const stored = (field: Field, bytes: Buffer, hide: readonly string[] = [VALUE]): Buffer => {
  const out: unknown = JSON.parse(
    acpEncoded(hide).line(update(field.make(bytes.toString("base64")))),
  );
  return Buffer.from(fieldAt(out, "params", "update", ...field.path), "base64");
};

// A seeded generator, so the corpus is the same on every run.
const seeded = (seed: number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const binary = (next: () => number, size: number): Buffer => {
  const bytes = Buffer.alloc(size);
  for (let at = 0; at < size; at++) bytes[at] = Math.floor(next() * 256);
  return bytes;
};
const printable = (next: () => number, size: number): Buffer => {
  const bytes = Buffer.alloc(size);
  for (let at = 0; at < size; at++) bytes[at] = 32 + Math.floor(next() * 95);
  return bytes;
};

const ENV = "HOME=/home/app\nDEBUG=1\nAPI_KEY=";

test("a .env file in a text field cut inside a value stores the mark from 8 held characters, a shorter ending as written", () => {
  const wrong: string[] = [];
  for (const [name, field] of Object.entries(TEXT_FIELDS))
    for (let held = 1; held < VALUE.length; held++) {
      const file = Buffer.from(`${ENV}${VALUE.slice(0, held)}`);
      const want = held >= 8 ? Buffer.from(`${ENV}${HIDDEN}`) : file;
      if (!stored(field, file).equals(want)) wrong.push(`${name} at ${held}`);
    }
  expect(wrong).toEqual([]);
});

// Text after the field's last invalid UTF-8 sequence: what is held at the field's end begins a
// value, whose UTF-8 is valid, so it always lies in that text and follows the text rule.
const TAILS: Readonly<Record<string, Buffer>> = {
  "after a binary header": Buffer.concat([binary(seeded(7), 256), Buffer.from("\nKEY=")]),
  "in a Latin-1 .env": Buffer.from("# caf\u00e9 config\nHOME=/root\nKEY=", "latin1"),
  "next to one invalid byte": Buffer.from([0xff]),
};

test("text after the last invalid UTF-8 sequence, cut inside a value, stores the mark from 8 held characters", () => {
  const wrong: string[] = [];
  for (const [name, field] of Object.entries(TEXT_FIELDS))
    for (const [kind, before] of Object.entries(TAILS))
      for (let held = 1; held < VALUE.length; held++) {
        const blob = Buffer.concat([before, Buffer.from(VALUE.slice(0, held))]);
        const want = held >= 8 ? Buffer.concat([before, Buffer.from(HIDDEN)]) : blob;
        if (!stored(field, blob).equals(want)) wrong.push(`${name} ${kind} at ${held}`);
      }
  expect(wrong).toEqual([]);
});

test("a whole value in a binary field is masked", () => {
  const next = seeded(7);
  const leaked = Object.entries(TEXT_FIELDS).filter(([, field]) => {
    const whole = Buffer.concat([binary(next, 256), Buffer.from(VALUE), binary(next, 64)]);
    return stored(field, whole).includes(VALUE);
  });
  expect(leaked).toEqual([]);
});

test("image and audio data are binary whatever they hold: a text ending inside a value is kept, a whole value masked", () => {
  const wrong: string[] = [];
  for (const [name, field] of Object.entries(MEDIA_FIELDS)) {
    const file = Buffer.from(`${ENV}${VALUE.slice(0, 20)}`);
    if (!stored(field, file).equals(file)) wrong.push(`${name} changed`);
    if (stored(field, Buffer.from(`${ENV}${VALUE}\n`)).includes(VALUE)) wrong.push(`${name} kept`);
  }
  expect(wrong).toEqual([]);
});

// UTF-8 text a terminal or a tool writes with many control characters: each is text, so a value
// cut 10 characters in stores the mark, never those 10 characters.
const CONTROLLED: Readonly<Record<string, string>> = {
  "DEL and backspace edits": "$ cta\u007f\u007f\u007fatc\u007f\u007f\u007fcat .env\b\nKEY=",
  "SO/SI charset shifts":
    "\u000elqqqk\u000f\n\u000ex\u000f ok \u000ex\u000f\n\u000emqqqj\u000f\nKEY=",
  "C1 controls": "\u009b1mWARN\u009b0m\u0085\u009b2mlog\u009b0m\u0085\u0084KEY=",
  "a .env with NULs": "A=1\u0000B=2\u0000C=3\u0000D=4\u0000KEY=",
};

test("UTF-8 text full of control characters is text: a value cut 10 characters in stores the mark", () => {
  const seen = Object.entries(TEXT_FIELDS).flatMap(([name, field]) =>
    Object.entries(CONTROLLED).map(([kind, text]) => {
      const out = stored(field, Buffer.from(`${text}${VALUE.slice(0, 10)}`)).toString("utf8");
      return `${name}, ${kind}: ${out === `${text}${HIDDEN}` ? "mark" : JSON.stringify(out)}`;
    }),
  );
  expect(seen).toEqual(
    Object.keys(TEXT_FIELDS).flatMap((name) =>
      Object.keys(CONTROLLED).map((kind) => `${name}, ${kind}: mark`),
    ),
  );
});

// What sisyphuslabs/omo-harness-skill#237's masking stores for a field masked on its own: whole values hidden, its end as written.
const before = (bytes: Buffer): Buffer => {
  const redactor = bytesRedactor([VALUE]);
  return Buffer.concat([redactor.push(bytes), redactor.end()]);
};

test("a value-free corpus of 4000 binary and 4000 printable blobs gains no change in any field", () => {
  const next = seeded(244);
  // Half of each kind ends in a coincidental start of the value, shorter than 8 characters.
  const ending = (at: number) =>
    at % 2 === 0 ? Buffer.alloc(0) : Buffer.from(VALUE.slice(0, 1 + (at % 7)));
  const corpus = Array.from({ length: 8000 }, (_, at) => {
    const size = 1 + Math.floor(next() * 512);
    const body = at < 4000 ? binary(next, size) : printable(next, size);
    return Buffer.concat([body, ending(at)]);
  });
  const fields = { ...TEXT_FIELDS, ...MEDIA_FIELDS };
  const changed: string[] = [];
  for (const [name, field] of Object.entries(fields))
    for (const [at, blob] of corpus.entries())
      if (before(blob).equals(blob) && !stored(field, blob).equals(blob))
        changed.push(`${name} #${at}`);
  expect(changed).toEqual([]);
});
