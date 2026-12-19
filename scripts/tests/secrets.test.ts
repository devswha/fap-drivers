import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { HIDDEN } from "../src/core/redaction/redact.ts";
import {
  appendText,
  checkPublication,
  withPublication,
  writeText,
} from "../src/core/redaction/publication.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { HANDED_OPS, op_list } from "../src/ops/index.ts";
import { isRecord, type Json } from "../src/core/disk/files.ts";
import { callerFrame, encode } from "../src/link/frames.ts";
import { linkTo } from "../src/link/link.ts";
import { answer, framesOn } from "./support/link-kit/by-hand.ts";
import { helloBody, useKit } from "./support/link-kit/kit.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let reach: Reach | undefined;
const kit = useKit();

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  rig.release();
  if (reach !== undefined) await quietAll(reach.there);
  reach = undefined;
  rig.dispose();
});

const TOKEN = "tok_9f8e7d6c5b4a3210";

// Test #1 & #2 use a standalone ACP stdio responder that reads only process.env["API_AUTH"]
// so the test's own secret value is NEVER placed in process.env.
const writePieceAcpDriver = (base: string, dir: string, id: string, mode: "fail" | "ok"): void => {
  mkdirSync(dir, { recursive: true });
  // Keep the runnable agent outside FAP_DRIVERS_PATH so loadDrivers never imports it as a driver.
  const agentPath = join(base, `${id}-agent.ts`);
  writeFileSync(
    agentPath,
    `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const raw = process.env["API_AUTH"] ?? "";
const token = raw.split(" ")[1] ?? raw;
const asciiEsc = JSON.stringify(token).slice(1, -1).replaceAll("&", "\\\\u0026").replace(/\\u00e9/g, "\\\\u00e9");
const jsonEsc = JSON.stringify(token).slice(1, -1);
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ id: req.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (req.method === "session/new") {
    send({ id: req.id, result: { sessionId: "s-piece-1" } });
  } else if (req.method === "session/prompt") {
    process.stderr.write("stderr-piece: " + token + "\\n");
    send({
      method: "session/update",
      params: {
        sessionId: "s-piece-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-piece-1",
          title: "Run",
          kind: "execute",
          rawInput: { bare: token, json: jsonEsc, ascii: asciiEsc },
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "s-piece-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "bare:" + token } },
      },
    });
    if (${JSON.stringify(mode)} === "fail") {
      send({ id: req.id, error: { code: -32603, message: "boom: " + token } });
    } else {
      send({ id: req.id, result: { stopReason: "end_turn" } });
    }
  }
}
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({ fap: 1, id, label: "Piece ACP", wire: "acp", command: [agentPath] }),
  );
};

test("a secret token printed alone is hidden in events, thread_read, error and transcript", async () => {
  const drivers = join(rig.base, "drivers-piece-1");
  writePieceAcpDriver(rig.base, drivers, "acp-piece-1", "fail");
  const client = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers },
    secrets: { API_AUTH: `Bearer ${TOKEN}` },
    home: rig.base,
  });
  try {
    const { thread } = ok(
      await client.thread_create({ harness: "acp-piece-1", prompt: "go" }),
    ).thread;
    const read = ok(await client.thread_read({ thread, wait_ms: 5000, view: "full" }));
    const events = await Array.fromAsync(
      client.subscribe({ thread, from_seq: 0, until_idle: true }),
    );
    const dir = threadPath(client.settings.stateDir, thread);
    const files = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    expect(files.some((file) => file.endsWith(".stderr.log") || file.endsWith("raw.ndjson"))).toBe(
      true,
    );
    const onDisk = files.map((file) => readFileSync(file, "utf8")).join("\n");
    const combined = JSON.stringify({ read, events }) + onDisk;
    expect(combined).not.toContain(TOKEN);
    expect(combined).toContain(HIDDEN);
    expect(read.turn?.status).toBe("error");
    expect(read.turn?.error ?? "").not.toContain(TOKEN);
    expect(read.turn?.error ?? "").toContain(HIDDEN);
  } finally {
    await quietAll(client);
  }
});

test("JSON-escaped and ASCII-escaped secret parts in a tool call input are hidden", async () => {
  const secretPiece = "tok_esc&9988\u00e9xyz";
  const drivers = join(rig.base, "drivers-piece-2");
  writePieceAcpDriver(rig.base, drivers, "acp-piece-2", "ok");
  const client = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers },
    secrets: { API_AUTH: `Bearer ${secretPiece}` },
    home: rig.base,
  });
  try {
    const { thread } = ok(
      await client.thread_create({ harness: "acp-piece-2", prompt: "run tool" }),
    ).thread;
    const read = ok(await client.thread_read({ thread, wait_ms: 5000, view: "full" }));
    const events = await Array.fromAsync(
      client.subscribe({ thread, from_seq: 0, until_idle: true }),
    );
    const text = JSON.stringify({ read, events });
    expect(text).not.toContain(secretPiece);
    expect(text).not.toContain("tok_esc");
    expect(text).not.toContain("\\u0026");
    expect(text).toContain(HIDDEN);
  } finally {
    await quietAll(client);
  }
});

test("a secret part under MIN_HANDED is refused secret_too_short_to_mask with nothing created", async () => {
  for (const bad of ["Bearer xyz123", "longenough xyz1234", "Bearer", "xyz1234"]) {
    const client = connect({
      env: testEnv(rig),
      secrets: { API_AUTH: bad },
      home: rig.base,
    });
    try {
      const created = await client.thread_create({ harness: "echo", prompt: "hello" });
      expect(created).toMatchObject({
        kind: "error",
        error: {
          code: "invalid_arguments",
          details: { reason: "secret_too_short_to_mask", names: ["API_AUTH"] },
        },
      });
      if (bad !== "Bearer") expect(JSON.stringify(created)).not.toContain(bad);
      else if (created.kind === "error") expect(created.error.message).not.toContain(bad);
      expect(ok(await client.thread_list({})).threads).toEqual([]);
    } finally {
      await quietAll(client);
    }
  }
});

test("leading HTTP scheme words alone are exempt and never treated as a short part", async () => {
  const client = connect({
    env: testEnv(rig),
    secrets: { AUTH_A: `Bearer ${TOKEN}`, AUTH_B: `Basic ${TOKEN}`, AUTH_C: `apikey ${TOKEN}` },
    home: rig.base,
  });
  try {
    const made = ok(
      await client.thread_create({ harness: "echo", prompt: "sample text AUTH_A t1" }),
    );
    await quiet(client, made.thread.thread);
    const events = await Array.fromAsync(
      client.subscribe({ thread: made.thread.thread, from_seq: 0, until_idle: true }),
    );
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect(JSON.stringify(events)).toContain(HIDDEN);
  } finally {
    await quietAll(client);
  }
});

test("a non-secret env value keeps ordinary words visible in output and events", async () => {
  const client = connect({
    env: { ...testEnv(rig), DESCRIPTION: "internal database server" },
    home: rig.base,
  });
  try {
    const { thread } = ok(
      await client.thread_create({ harness: "echo", prompt: "plain database server words" }),
    ).thread;
    const read = ok(await client.thread_read({ thread, wait_ms: 5000 }));
    expect(read.turn?.response).toContain("database");
    expect(read.turn?.response).not.toContain(HIDDEN);
  } finally {
    await quietAll(client);
  }
});

test("a variable named in both env and secrets is refused env_secret_duplicate", async () => {
  const client = connect({
    env: { ...testEnv(rig), API_AUTH: "present-in-env" },
    secrets: { API_AUTH: `Bearer ${TOKEN}` },
    home: rig.base,
  });
  try {
    const created = await client.thread_create({ harness: "echo", prompt: "hello" });
    expect(created).toMatchObject({
      kind: "error",
      error: {
        code: "invalid_arguments",
        details: { reason: "env_secret_duplicate", names: ["API_AUTH"] },
      },
    });
    expect(ok(await client.thread_list({})).threads).toEqual([]);
  } finally {
    await quietAll(client);
  }
});

test("device calls carry secrets only on HANDED_OPS (L19) and older far hosts refuse env_unsupported", async () => {
  const ops = op_list().map((op) => op.name);
  const expected = Object.fromEntries(ops.map((op) => [op, HANDED_OPS.includes(op)]));

  // Pipe route L19 check
  const pipeKit = kit();
  const pipeClient = connect({
    env: { ...pipeKit.reach.env },
    secrets: { API_AUTH: `Bearer ${TOKEN}` },
    home: pipeKit.rig.base,
  });
  const route = pipeKit.piped({
    client: pipeClient,
    host: async (pair) => {
      for await (const frame of framesOn(pair.far)) {
        if (!("id" in frame) || (frame.method !== "hello" && frame.method !== "call")) continue;
        await answer(pair.far, {
          id: frame.id,
          result: frame.method === "hello" ? helloBody() : { kind: "ok" },
        });
      }
    },
  });
  for (const op of ops) await route.link.call(op, {});
  const pipeMatrix: Record<string, boolean> = {};
  const pipeLeaks: string[] = [];
  for (const line of route.opened.flatMap((pair) => pair.sent())) {
    const frame = callerFrame(line);
    if (frame === undefined || !("id" in frame) || frame.method !== "call") {
      if (line.includes(TOKEN)) pipeLeaks.push(line);
      continue;
    }
    const { secrets, ...rest } = frame.params;
    pipeMatrix[frame.params.op] = secrets !== undefined;
    if (encode({ ...frame, params: rest }).includes(TOKEN)) pipeLeaks.push(line);
  }
  expect({ matrix: pipeMatrix, leaks: pipeLeaks }).toEqual({ matrix: expected, leaks: [] });

  // Older far host without `secrets: true` in hello -> env_unsupported on both pipe and exec
  const oldPipeClient = connect({
    env: { ...pipeKit.reach.env },
    secrets: { API_AUTH: `Bearer ${TOKEN}` },
    home: pipeKit.rig.base,
  });
  const oldPipe = pipeKit.piped({
    client: oldPipeClient,
    device: "older-pipe",
    host: async (pair) => {
      for await (const frame of framesOn(pair.far)) {
        if (!("id" in frame) || (frame.method !== "hello" && frame.method !== "call")) continue;
        const { secrets: _drop, ...legacyHello } = helloBody();
        await answer(pair.far, {
          id: frame.id,
          result: frame.method === "hello" ? legacyHello : { kind: "ok" },
        });
      }
    },
  });
  const refusedPipe = await oldPipe.link.call("thread_create", { harness: "echo", prompt: "x" });
  expect(refusedPipe).toMatchObject({
    kind: "error",
    error: {
      code: "unsupported",
      details: { device: "older-pipe", reason: "env_unsupported", names: ["API_AUTH"] },
    },
  });

  // Exec route L19 check & legacy host check
  const execReach = makeReach(rig, "ssh");
  reach = execReach;
  const logDir = join(rig.base, "exec-envelopes");
  mkdirSync(logDir, { recursive: true });
  const spy = join(rig.base, "spy-count");
  writeFileSync(spy, "");
  const pathEnv = execReach.scripted(
    "ssh",
    `n=$(ls "${logDir}" | grep -c argv || true)\nprintf '%s' "$*" >"${logDir}/$n.argv"\ncat >"${logDir}/$n.stdin"\necho '{"kind":"ok"}'`,
  );
  const execClient = connect({
    env: { ...execReach.env, PATH: pathEnv },
    secrets: { API_AUTH: `Bearer ${TOKEN}` },
    home: rig.base,
  });
  const execLink = linkTo(execClient.settings, "far-box");
  const execOps = ops.filter((op) => op !== "hello");
  for (const op of execOps) await execLink.call(op, {});
  const execHello = await execLink.call("hello", {});
  expect(JSON.stringify(execHello)).not.toContain(TOKEN);
  await execLink.close();

  const olderSkill = join(execReach.far, ".agents", "skills", "fap-drivers");
  unlinkSync(olderSkill);
  mkdirSync(join(olderSkill, "scripts"), { recursive: true });
  writeFileSync(
    join(olderSkill, "scripts", "cli.ts"),
    'console.log(JSON.stringify({ kind: "error", error: { code: "invalid_arguments", message: "old" } }));',
  );
  const oldExecClient = connect({
    env: { ...execReach.env },
    secrets: { API_AUTH: `Bearer ${TOKEN}` },
    home: rig.base,
  });
  const refusedExec = await oldExecClient
    .device("older-exec")
    .thread_create({ harness: "echo", prompt: "x" });
  expect(refusedExec).toMatchObject({
    kind: "error",
    error: {
      code: "unsupported",
      details: { device: "older-exec", reason: "env_unsupported", names: ["API_AUTH"] },
    },
  });
  // Verify exec captured stdin envelopes match HANDED_OPS and no argv leaked TOKEN
  const argvFiles = Array.from({ length: execOps.length }, (_, i) => i);
  const execMatrix: Record<string, boolean> = {};
  for (const i of argvFiles) {
    const argv = readFileSync(join(logDir, `${i}.argv`), "utf8");
    expect(argv).not.toContain(TOKEN);
    const stdinRaw = readFileSync(join(logDir, `${i}.stdin`), "utf8") || "{}";
    const body: unknown = JSON.parse(stdinRaw);
    const op = /([a-z_]+)'?$/.exec(argv)?.[1] ?? "";
    const params: Json =
      argv.includes("--envelope") && isRecord(body) && isRecord(body["params"])
        ? body["params"]
        : isRecord(body)
          ? body
          : {};
    expect(JSON.stringify(params)).not.toContain(TOKEN);
    execMatrix[op] = argv.includes("--envelope") && isRecord(body) && isRecord(body["secrets"]);
  }
  expect(execMatrix).toEqual(
    Object.fromEntries(execOps.map((op) => [op, HANDED_OPS.includes(op)])),
  );
  await oldExecClient.close();
  await execClient.close();
  await oldPipeClient.close();
  await pipeClient.close();
});

test("publication checks refuse any write or thread argument holding a secret piece", async () => {
  const dest = join(rig.base, "leak-out.txt");
  const secretNames = new Set(["API_AUTH"]);
  let checkError: unknown;
  try {
    withPublication(
      { API_AUTH: `Bearer ${TOKEN}` },
      () => checkPublication({ nested: { token: TOKEN } }),
      secretNames,
    );
  } catch (error) {
    checkError = error;
  }
  expect(checkError).toMatchObject({
    body: { details: { reason: "env_in_arguments", names: ["API_AUTH"] } },
  });
  let writeError: unknown;
  try {
    await withPublication(
      { API_AUTH: `Bearer ${TOKEN}` },
      () => writeText(dest, `token=${TOKEN}\n`),
      secretNames,
    );
  } catch (error) {
    writeError = error;
  }
  expect(writeError).toMatchObject({
    body: { details: { reason: "env_in_arguments", names: ["API_AUTH"] } },
  });
  let appendError: unknown;
  try {
    await withPublication(
      { API_AUTH: `Bearer ${TOKEN}` },
      () => appendText(dest, JSON.stringify({ h: `\\u0074ok_9f8e7d6c5b4a3210` })),
      secretNames,
    );
  } catch (error) {
    appendError = error;
  }
  expect(appendError).toMatchObject({
    body: { details: { reason: "env_in_arguments", names: ["API_AUTH"] } },
  });
});
