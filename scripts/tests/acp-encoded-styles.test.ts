import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { lineRedactor } from "../src/core/redaction/redact.ts";
import { acpEncoded } from "../src/wire/acp/encoded.ts";
import { ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// Every way an agent may write base64 bytes: either alphabet, padded or not, unwrapped, wrapped at
// 64 or 76 columns by LF or CRLF, or spaced in groups. For each, a handed value at a random offset
// of the bytes is not recoverable by any lenient decoder from what is stored, in every field the
// host decodes, after both passes the runner applies (the rewrite, then the text pass).

const SECRET = "tok>>>???>>>???-sk-live-51NzQe8RtYw3Ui";

type Style = { readonly name: string; readonly encode: (bytes: Buffer) => string };
const groups = (text: string, every: number, by: string): string =>
  (text.match(new RegExp(`.{1,${every}}`, "g")) ?? []).join(by);
const STYLES: readonly Style[] = (["base64", "base64url"] as const).flatMap((alphabet) =>
  [true, false].flatMap((padded) => {
    const plain = (bytes: Buffer) => {
      const text = bytes.toString(alphabet).replace(/=+$/, "");
      return padded ? text.padEnd(Math.ceil(text.length / 4) * 4, "=") : text;
    };
    const layouts: readonly [string, (text: string) => string][] = [
      ["unwrapped", (text) => text],
      ["lf64", (text) => groups(text, 64, "\n")],
      ["lf76", (text) => groups(text, 76, "\n")],
      ["crlf64", (text) => groups(text, 64, "\r\n")],
      ["crlf76", (text) => groups(text, 76, "\r\n")],
      ["spaced", (text) => groups(text, 4, " ")],
    ];
    return layouts.map(([layout, shape]) => ({
      name: `${alphabet}/${padded ? "padded" : "unpadded"}/${layout}`,
      encode: (bytes: Buffer) => shape(plain(bytes)),
    }));
  }),
);

// What any lenient decoder could make of a stored field: white space dropped, either alphabet.
const recovered = (stored: string): string[] => {
  const chars = stored.replace(/[ \t\r\n]/g, "");
  return (["base64", "base64url"] as const).map((alphabet) =>
    Buffer.from(chars, alphabet).toString("latin1"),
  );
};

const random = (size: number): Buffer => {
  const bytes = Buffer.alloc(size);
  for (let at = 0; at < size; at++) bytes[at] = 32 + Math.floor(Math.random() * 90);
  return bytes;
};
const holding = (): Buffer => {
  const offset = Math.floor(Math.random() * 120);
  return Buffer.concat([random(offset), Buffer.from(SECRET), random(40 + offset)]);
};

const update = (body: object) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s", update: body },
  });
const FIELDS: readonly [string, (data: string) => object, RegExp][] = [
  [
    "image data",
    (data) => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", mimeType: "image/png", data },
    }),
    /"data":"((?:[^"\\]|\\.)*)"/,
  ],
  [
    "audio data",
    (data) => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "audio", mimeType: "audio/wav", data },
    }),
    /"data":"((?:[^"\\]|\\.)*)"/,
  ],
  [
    "resource blob",
    (data) => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "resource", resource: { uri: "file:///x", blob: data } },
    }),
    /"blob":"((?:[^"\\]|\\.)*)"/,
  ],
  [
    "v2 terminal chunk",
    (data) => ({ sessionUpdate: "terminal_output_chunk", terminalId: "t", data }),
    /"data":"((?:[^"\\]|\\.)*)"/,
  ],
  [
    "v2 terminal output snapshot",
    (data) => ({ sessionUpdate: "terminal_update", terminalId: "t", output: { data } }),
    /"data":"((?:[^"\\]|\\.)*)"/,
  ],
];

// The runner's two passes over one stdout line: the encoded rewrite, then the text pass.
const stored = (line: string): string => {
  const text = lineRedactor([SECRET]);
  return text.push(`${acpEncoded([SECRET]).line(line)}\n`) + text.end();
};

test("no style of base64 in any decoded field keeps a recoverable value", () => {
  const leaks: string[] = [];
  for (const [field, body, pattern] of FIELDS)
    for (const style of STYLES)
      for (let round = 0; round < 8; round++) {
        const out = stored(update(body(style.encode(holding()))));
        const raw = pattern.exec(out)?.[1] ?? "";
        const value: unknown = JSON.parse(`"${raw}"`);
        const kept = typeof value === "string" ? value : "";
        if (out.includes(SECRET) || recovered(kept).some((text) => text.includes(SECRET)))
          leaks.push(`${field} ${style.name}`);
      }
  expect([...new Set(leaks)]).toEqual([]);
});

test("a field that decodes but holds no value is stored exactly as written", () => {
  for (const data of ["test data", "QUJD REVG", "abcdefgh\nijklmnop"]) {
    const line = update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", mimeType: "image/png", data },
    });
    expect(acpEncoded([SECRET]).line(line)).toBe(line);
  }
});

test("ordinary prose and a hex string survive byte for byte in every decoded field", () => {
  const texts = ["test data", "hello world this is fine", "deadbeef00112233aabbccdd", "QUJD REVG"];
  const changed: string[] = [];
  for (const [field, body] of FIELDS)
    for (const text of texts) {
      const line = update(body(text));
      if (stored(line) !== `${line}\n`) changed.push(`${field}: ${text}`);
    }
  expect(changed).toEqual([]);
});

test("base64 broken by any white space a writer may use is decoded and masked", () => {
  const bytes = Buffer.from(`k=${SECRET};`);
  const text = bytes.toString("base64");
  for (const space of ["\f", "\v", "\u00a0", "\u2028", "\u3000", "\u200b"]) {
    const data = groups(text, 8, space);
    const line = update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "resource", resource: { uri: "file:///x", blob: data } },
    });
    const out = stored(line);
    const raw = /"blob":"((?:[^"\\]|\\.)*)"/.exec(out)?.[1] ?? "";
    const value: unknown = JSON.parse(`"${raw}"`);
    const kept = typeof value === "string" ? value : "";
    expect(recovered(kept).some((each) => each.includes(SECRET))).toBe(false);
  }
});

test("a field that is not base64 and holds no value is stored exactly as sent", () => {
  for (const data of ["not base64 at all, just words!", "C:\\temp\\out.txt", "a=b&c=d"]) {
    const line = update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", mimeType: "image/png", data },
    });
    expect(acpEncoded([SECRET]).line(line)).toBe(line);
  }
});

test("a base64 field naming a handed value as text is the text pass's whole, never partly decoded", () => {
  // Its bytes end in what could begin the other value, which a decoding rewrite would hold back,
  // cutting the text the second value is written in.
  const named = Buffer.from("zzzzzzgh").toString("base64url");
  const hide = ["ghp_7Qk2Vb9XrT4mLw8sZp3nYc6d", named];
  const line = update({ sessionUpdate: "terminal_output_chunk", terminalId: "t", data: named });
  const text = lineRedactor(hide);
  const out = text.push(`${acpEncoded(hide).line(line)}\n`) + text.end();
  expect({
    named: out.includes(named.slice(0, 8)),
    marked: out.includes("<handed value>"),
  }).toEqual({
    named: false,
    marked: true,
  });
});

let rig: Rig;
let client: Harness | undefined;
beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  if (client !== undefined) await quietAll(client);
  client = undefined;
  rig.dispose();
});

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

const stringsOf = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(stringsOf);
  return [];
};

// Every string value of every stored JSON line, and every stored text, as a lenient decoder sees it.
const leaked = (): boolean =>
  files(join(rig.base, "state")).some((path) => {
    const text = readFileSync(path, "utf8");
    if (text.includes(SECRET)) return true;
    const strings = text.split("\n").flatMap((line) => {
      try {
        return stringsOf(JSON.parse(line));
      } catch {
        return [line];
      }
    });
    return strings.some((value) => recovered(value).some((each) => each.includes(SECRET)));
  });

for (const version of [1, 2] as const)
  test(`v${version}: every style in every decoded field is stored unrecoverable, end to end`, async () => {
    const drivers = join(rig.base, "drivers");
    mkdirSync(drivers, { recursive: true });
    const spec = {
      fap: 1,
      id: "styles",
      label: "ACP stand-in",
      wire: "acp",
      command: [join(import.meta.dir, "support", "fake-acp.ts")],
    };
    writeFileSync(join(drivers, "styles.json"), JSON.stringify(spec));
    const updates = FIELDS.filter(([field]) => version === 2 || !field.startsWith("v2 ")).flatMap(
      ([, body]) => STYLES.map((style) => body(style.encode(holding()))),
    );
    rig.set("FAKE_ACP", JSON.stringify({ versions: [version], updates }));
    const made = connect({
      env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers, TOKEN: SECRET },
      home: rig.base,
    });
    client = made;
    const thread = ok(await made.thread_create({ harness: "styles", prompt: "one" })).thread.thread;
    const read = ok(await made.thread_read({ thread, wait_ms: WAIT_MS }));
    await quiet(made, thread);
    expect({ status: read.turn?.status, leaked: leaked() }).toEqual({
      status: "success",
      leaked: false,
    });
  });
