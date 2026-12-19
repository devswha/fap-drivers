import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { isRecord } from "../src/core/disk/files.ts";
import { HIDDEN, maskText } from "../src/core/redaction/redact.ts";
import { acpEncoded } from "../src/wire/acp/encoded.ts";
import { ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// Bytes an agent's output carries in base64 are stored masked: on v1 the host-run terminal's
// chunks (the runner hands the values through the peer), on v2 (sisyphuslabs/omo-harness-skill#221) the terminal output the
// agent sends itself, and on both the image, audio and resource bytes of the content it sends.

const SECRET = "ghp_7Qk2Vb9XrT4mLw8sZp3nYc6dHf1jEa5uGi0o";
const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");

const update = (body: object) =>
  JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId: "s", update: body },
  });
const chunk = (terminalId: string, bytes: Buffer) =>
  update({ sessionUpdate: "terminal_output_chunk", terminalId, data: bytes.toString("base64") });

const dataOf = (line: string): Buffer => {
  const parsed: unknown = JSON.parse(line);
  const params = isRecord(parsed) ? parsed["params"] : undefined;
  const body = isRecord(params) ? params["update"] : undefined;
  const data = isRecord(body) ? body["data"] : undefined;
  return Buffer.from(typeof data === "string" ? data : "", "base64");
};

test("a value cut between two of a terminal's updates at every byte is hidden", () => {
  const whole = Buffer.from(`token=${SECRET}\n`);
  for (let cut = 0; cut <= whole.length; cut++) {
    const rewrite = acpEncoded([SECRET]).line;
    const first = rewrite(chunk("t1", whole.subarray(0, cut)));
    const second = rewrite(chunk("t1", whole.subarray(cut)));
    expect(Buffer.concat([dataOf(first), dataOf(second)]).toString()).toBe(`token=${HIDDEN}\n`);
  }
});

test("chunks without a terminal id share one redactor, as the fold stores them under one id", () => {
  const whole = Buffer.from(`token=${SECRET}\n`);
  const bare = (bytes: Buffer) =>
    update({ sessionUpdate: "terminal_output_chunk", data: bytes.toString("base64") });
  for (let cut = 0; cut <= whole.length; cut++) {
    const rewrite = acpEncoded([SECRET]).line;
    const first = rewrite(bare(whole.subarray(0, cut)));
    const second = rewrite(bare(whole.subarray(cut)));
    expect(Buffer.concat([dataOf(first), dataOf(second)]).toString()).toBe(`token=${HIDDEN}\n`);
  }
});

test("a value written as plain text in a base64 field is left for the text pass, never re-encoded", () => {
  const rewrite = acpEncoded([SECRET]).line;
  const frames = [
    chunk("t1", Buffer.alloc(0)).replace('"data":""', `"data":"k=${SECRET}"`),
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", mimeType: "image/png", data: `k=${SECRET}` },
    }),
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "resource", resource: { uri: "file:///x", blob: `k=${SECRET}` } },
    }),
  ];
  for (const frame of frames) expect(rewrite(frame)).toBe(frame);
});

test("a field is decoded only when it is base64 in one alphabet, either one", () => {
  const bytes = Buffer.from(`k=${SECRET};`);
  const imageOf = (data: string) =>
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "image", mimeType: "image/png", data },
    });
  const imageData = (line: string): string => {
    const parsed: unknown = JSON.parse(line);
    const params = isRecord(parsed) ? parsed["params"] : undefined;
    const body = isRecord(params) ? params["update"] : undefined;
    const content = isRecord(body) ? body["content"] : undefined;
    return isRecord(content) && typeof content["data"] === "string" ? content["data"] : "";
  };
  const rewrite = acpEncoded([SECRET]).line;
  const standard = imageData(rewrite(imageOf(bytes.toString("base64"))));
  const url = imageData(rewrite(imageOf(bytes.toString("base64url"))));
  expect({
    standard: Buffer.from(standard, "base64").toString(),
    url: Buffer.from(url, "base64url").toString(),
    urlKept: /^[A-Za-z0-9_-]+$/.test(url),
  }).toEqual({ standard: `k=${HIDDEN};`, url: `k=${HIDDEN};`, urlKept: true });
});

// A value whose base64 holds + and /, so its base64url holds - and _.
const SIGNS = "tok>>>???>>>???-value-0123";

const wrapped = (text: string, every: number, by: string): string =>
  (text.match(new RegExp(`.{1,${every}}`, "g")) ?? []).join(by);

test("base64 wrapped, spaced or padded is decoded, masked, and the bytes after the value survive", () => {
  const bytes = Buffer.from(`KEY=${SIGNS}\nNEXT=${"kept ".repeat(20)}\n`);
  const standard = bytes.toString("base64");
  const forms = {
    lf76: wrapped(standard, 76, "\n"),
    crlf76: wrapped(standard, 76, "\r\n"),
    spaced: wrapped(standard, 4, " "),
    urlPadded: `${bytes.toString("base64url")}==`.slice(
      0,
      bytes.toString("base64url").length + ((4 - (bytes.toString("base64url").length % 4)) % 4),
    ),
  };
  const out = Object.fromEntries(
    Object.entries(forms).map(([name, data]) => {
      const line = update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "resource", resource: { uri: "file:///.env", blob: data } },
      });
      const blob = /"blob":"([^"]*)"/.exec(acpEncoded([SIGNS]).line(line))?.[1] ?? "";
      return [name, Buffer.from(blob, name === "urlPadded" ? "base64url" : "base64").toString()];
    }),
  );
  const expected = `KEY=${HIDDEN}\nNEXT=${"kept ".repeat(20)}\n`;
  expect(out).toEqual({ lf76: expected, crlf76: expected, spaced: expected, urlPadded: expected });
});

test("one terminal's chunks, one plain and one wrapped, are masked as one stream", () => {
  const whole = Buffer.from(`v=${SIGNS}\n`);
  const half = 9;
  const rewrite = acpEncoded([SIGNS]).line;
  const first = rewrite(chunk("t", whole.subarray(0, half)));
  const wrappedData = wrapped(whole.subarray(half).toString("base64"), 8, "\n");
  const second = rewrite(
    update({ sessionUpdate: "terminal_output_chunk", terminalId: "t", data: wrappedData }),
  );
  expect(Buffer.concat([dataOf(first), dataOf(second)]).toString()).toBe(`v=${HIDDEN}\n`);
});

test("a canonical base64 string that holds a value as text is masked as text", () => {
  const value = "AbCdEfGh12345678";
  const data = `QUJD${value}QUJD`;
  expect(Buffer.from(data, "base64").toString("base64")).toBe(data);
  const line = update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "image", mimeType: "image/png", data },
  });
  const stored = maskText([value], acpEncoded([value]).line(line));
  expect({ text: stored.includes(value), marked: stored.includes(HIDDEN) }).toEqual({
    text: false,
    marked: true,
  });
});

test("each terminal is held apart, and other frames pass unchanged", () => {
  const rewrite = acpEncoded([SECRET]).line;
  const half = SECRET.length / 2;
  const a1 = rewrite(chunk("a", Buffer.from(SECRET.slice(0, half))));
  const b = rewrite(chunk("b", Buffer.from("plain\n")));
  const a2 = rewrite(chunk("a", Buffer.from(`${SECRET.slice(half)}\n`)));
  const other = update({ sessionUpdate: "x" });
  expect({
    a: Buffer.concat([dataOf(a1), dataOf(a2)]).toString(),
    b: dataOf(b).toString(),
    other: rewrite(other),
  }).toEqual({ a: `${HIDDEN}\n`, b: "plain\n", other });
});

test("image, audio and resource bytes the agent sends are decoded, masked and re-encoded", () => {
  const encoded = Buffer.from(`k=${SECRET};`).toString("base64");
  const line = update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "image", mimeType: "image/png", data: encoded },
    rawOutput: {
      audio: { type: "audio", mimeType: "audio/wav", data: encoded },
      resource: { type: "resource", resource: { uri: "file:///x", blob: encoded } },
    },
  });
  const out = acpEncoded([SECRET]).line(line);
  const decoded = [...out.matchAll(/"(?:data|blob)":"([A-Za-z0-9+/=]+)"/g)].map((match) =>
    Buffer.from(match[1] ?? "", "base64").toString(),
  );
  expect(decoded).toEqual([`k=${HIDDEN};`, `k=${HIDDEN};`, `k=${HIDDEN};`]);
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

// Every file under the state folder: as text, and every base64 field decoded.
const storedForms = () => {
  const stored = files(join(rig.base, "state")).map((path) => readFileSync(path, "utf8"));
  const decoded = stored.flatMap((text) =>
    [...text.matchAll(/"(?:data|blob)":"([A-Za-z0-9+/=]+)"/g)].map((match) =>
      Buffer.from(match[1] ?? "", "base64").toString("latin1"),
    ),
  );
  return {
    chunks: decoded.length > 0,
    plain: stored.some((text) => text.includes(SECRET)),
    decoded: decoded.some((text) => text.includes(SECRET)),
    joined: decoded.join("").includes(SECRET),
  };
};

const standIn = (fake: object): Harness => {
  const drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  const spec = { fap: 1, id: "standin", label: "ACP stand-in", wire: "acp", command: [FAKE_ACP] };
  writeFileSync(join(drivers, "standin.json"), JSON.stringify(spec));
  rig.set("FAKE_ACP", JSON.stringify(fake));
  const made = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers, TOKEN: SECRET },
    home: rig.base,
  });
  client = made;
  return made;
};

const turnOf = async (made: Harness, preset?: "full-access") => {
  const thread = ok(
    await made.thread_create({
      harness: "standin",
      prompt: "one",
      ...(preset === undefined ? {} : { permission_preset: preset }),
    }),
  ).thread.thread;
  const read = ok(await made.thread_read({ thread, wait_ms: WAIT_MS }));
  await quiet(made, thread);
  return read.turn?.status;
};

const CLEAN = { chunks: true, plain: false, decoded: false, joined: false };

test("v1: a host-run terminal printing a handed value stores no chunk that decodes to it", async () => {
  const call = (id: string, method: string, params: object) => ({
    send: { id, method, params: { sessionId: "$sessionId", ...params } },
  });
  const made = standIn({
    caps: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
    script: [
      call("t0", "terminal/create", { command: "printenv", args: ["TOKEN"] }),
      call("t1", "terminal/wait_for_exit", { terminalId: "$terminalId" }),
      call("t2", "terminal/release", { terminalId: "$terminalId" }),
    ],
  });
  expect({ status: await turnOf(made, "full-access"), ...storedForms() }).toEqual({
    status: "success",
    ...CLEAN,
  });
});

test("v2: an agent's terminal output holding a handed value is stored masked, decoded or not", async () => {
  const whole = Buffer.from(`TOKEN=${SECRET}\n`);
  const piece = (bytes: Buffer) => ({
    sessionUpdate: "terminal_output_chunk",
    terminalId: "term-1",
    data: bytes.toString("base64"),
  });
  const made = standIn({
    versions: [2],
    updates: [piece(whole.subarray(0, 11)), piece(whole.subarray(11))],
  });
  expect({ status: await turnOf(made), ...storedForms() }).toEqual({ status: "success", ...CLEAN });
});

test("v1: an image the agent sends with a handed value in its bytes is stored masked", async () => {
  const data = Buffer.from(`png..${SECRET}..`).toString("base64");
  const made = standIn({
    updates: [
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "image", mimeType: "image/png", data },
      },
    ],
  });
  expect({ status: await turnOf(made), ...storedForms() }).toEqual({ status: "success", ...CLEAN });
});

test("v1: a resource the agent sends keeps its bytes around the hidden value, at every alignment", async () => {
  const blob = (prefix: string) =>
    Buffer.from(`${prefix}KEY=${SECRET}\nNEXT=kept\n`).toString("base64");
  const made = standIn({
    updates: ["", "a", "ab"].map((prefix) => ({
      sessionUpdate: "agent_message_chunk",
      content: { type: "resource", resource: { uri: "file:///.env", blob: blob(prefix) } },
    })),
  });
  const status = await turnOf(made);
  const [thread = ""] = readdirSync(join(rig.base, "state", "threads"));
  const events = readFileSync(join(rig.base, "state", "threads", thread, "events.ndjson"), "utf8");
  const blobs = [...events.matchAll(/"blob":"([A-Za-z0-9+/=]+)"/g)].map((match) =>
    Buffer.from(match[1] ?? "", "base64").toString(),
  );
  expect({ status, ...storedForms(), blobs }).toEqual({
    status: "success",
    ...CLEAN,
    blobs: ["", "a", "ab"].map((prefix) => `${prefix}KEY=${HIDDEN}\nNEXT=kept\n`),
  });
});

test("v1 and v2: a value written as plain text in a blob, an image's data or a terminal chunk is stored masked", async () => {
  const made = standIn({
    versions: [2],
    updates: [
      { sessionUpdate: "terminal_output_chunk", terminalId: "t", data: `k=${SECRET}` },
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "image", mimeType: "image/png", data: `k=${SECRET}` },
      },
      {
        sessionUpdate: "agent_message_chunk",
        content: { type: "resource", resource: { uri: "file:///x", blob: `k=${SECRET}` } },
      },
    ],
  });
  const status = await turnOf(made);
  const stored = files(join(rig.base, "state")).map((path) => readFileSync(path, "utf8"));
  const remapped = SECRET.replaceAll("_", "/");
  expect({
    status,
    plain: stored.some((text) => text.includes(SECRET)),
    remapped: stored.some((text) => text.includes(remapped)),
    marked: stored.some((text) => text.includes(`k=${HIDDEN}`)),
  }).toEqual({ status: "success", plain: false, remapped: false, marked: true });
});

// What a live reader is sent (thread_read's follower, the event stream, the editor face) is the
// same masked event log the runner stores: followed while the turn runs, a v2 terminal's
// ordinary output cut at every byte offset arrives byte for byte, its held tail included.
test("v2: a live reader gets a terminal's ordinary output byte for byte at every cut", async () => {
  const text = Buffer.from("test data, all done\n");
  const wrong: number[] = [];
  for (let cut = 0; cut <= text.length; cut += 1) {
    const piece = (bytes: Buffer) => ({
      sessionUpdate: "terminal_output_chunk",
      terminalId: "term-1",
      data: bytes.toString("base64"),
    });
    const drivers = join(rig.base, `drivers-${cut}`);
    mkdirSync(drivers, { recursive: true });
    const spec = { fap: 1, id: "standin", label: "ACP stand-in", wire: "acp", command: [FAKE_ACP] };
    writeFileSync(join(drivers, "standin.json"), JSON.stringify(spec));
    rig.set(
      "FAKE_ACP",
      JSON.stringify({
        versions: [2],
        updates: [
          piece(text.subarray(0, cut)),
          piece(text.subarray(cut)),
          { sessionUpdate: "terminal_update", terminalId: "term-1", exitStatus: { exitCode: 0 } },
        ],
      }),
    );
    const made = connect({
      env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers, TOKEN: "ta-secret-value-0001" },
      home: rig.base,
    });
    client = made;
    const created = ok(await made.thread_create({ harness: "standin", prompt: "one" }));
    const thread = created.thread.thread;
    const live: Buffer[] = [];
    for await (const event of made.events({
      thread,
      ...(created.prompt === undefined ? {} : { from_turn: created.prompt.turn_id }),
      until_idle: true,
      vocabulary: 2,
    }))
      if (event.kind === "terminal_chunk") live.push(Buffer.from(event.data, "base64"));
    await quiet(made, thread);
    if (!Buffer.concat(live).equals(text)) wrong.push(cut);
    await quietAll(made);
    client = undefined;
  }
  expect(wrong).toEqual([]);
}, 180_000);

test("v2: a terminal's held tail is stored as the mark in the turn the driver ends, and nothing more at the close", async () => {
  const start = Buffer.from(`out: ${SECRET.slice(0, 10)}`);
  const made = standIn({
    versions: [2],
    updates: [
      {
        sessionUpdate: "terminal_output_chunk",
        terminalId: "term-1",
        data: start.toString("base64"),
      },
    ],
  });
  // Each stored terminal chunk as [turn, text].
  const chunks = (thread: string): string[][] =>
    readFileSync(join(rig.base, "state", "threads", thread, "events.ndjson"), "utf8")
      .split("\n")
      .flatMap((line) => {
        if (line === "") return [];
        const event: unknown = JSON.parse(line);
        return isRecord(event) &&
          event["kind"] === "terminal_chunk" &&
          typeof event["data"] === "string"
          ? [[String(event["turn_id"]), Buffer.from(event["data"], "base64").toString("latin1")]]
          : [];
      });
  const thread = ok(await made.thread_create({ harness: "standin", prompt: "one" })).thread.thread;
  ok(await made.thread_read({ thread, wait_ms: WAIT_MS }));
  await quiet(made, thread);
  const first = chunks(thread);
  ok(await made.thread_send({ thread, message: "two" }));
  ok(await made.thread_read({ thread, wait_ms: WAIT_MS }));
  await quiet(made, thread);
  ok(await made.thread_close({ thread }));
  // Every stored file, and every base64 field in it decoded: no piece of the value's start in clear.
  const clear = files(join(rig.base, "state")).some((path) => {
    const text = readFileSync(path, "latin1");
    const decoded = [...text.matchAll(/"(?:data|blob)":"([A-Za-z0-9+/=]+)"/g)].map((match) =>
      Buffer.from(match[1] ?? "", "base64").toString("latin1"),
    );
    return [text, ...decoded].some((each) => each.includes(SECRET.slice(0, 4)));
  });
  expect({ first, closed: chunks(thread), forms: storedForms(), clear }).toEqual({
    first: [
      ["t0001", "out: "],
      ["t0001", HIDDEN],
    ],
    closed: [
      ["t0001", "out: "],
      ["t0001", HIDDEN],
      ["t0002", "out: "],
      ["t0002", HIDDEN],
    ],
    forms: { chunks: true, plain: false, decoded: false, joined: false },
    clear: false,
  });
});
