import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import {
  acp,
  connect,
  eventLine,
  isRecord,
  type Harness,
  type Json,
  type ThreadEvent,
} from "../sdk.ts";
import { resolveSettings } from "../src/core/env.ts";
import { eventsFile, openEventLog } from "../src/core/events.ts";
import { parseJsonLine } from "../src/core/files.ts";
import { ThreadId, TurnId } from "../src/core/ids.ts";
import { clip, shown } from "../src/core/progress.ts";
import { HIDDEN } from "../src/core/redact.ts";
import { openRequests, requestPolicy } from "../src/core/requests.ts";
import { DEPTH_MAX, META_MAX, REQUEST_MAX, RUN_MAX, sanitizeRequest } from "../src/core/shown.ts";
import { threadPath } from "../src/core/store.ts";
import { parseEntry } from "../src/core/transcript.ts";
import { openEditor, type Editor } from "./support/acp-editor.ts";
import { ok, quietAll, testEnv } from "./support/client.ts";
import { controlQueue } from "./support/control-queue.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { manualClock } from "./support/scripted-rpc.ts";

let rig: Rig;
let client: Harness | undefined;
let editor: Editor | undefined;

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  if (editor !== undefined) await editor.disconnect();
  editor = undefined;
  if (client !== undefined) await quietAll(client);
  client = undefined;
  rig.dispose();
});

const depthOf = (value: unknown, level = 0): number => {
  if (Array.isArray(value)) {
    return value.reduce((max, item) => Math.max(max, depthOf(item, level + 1)), level);
  }
  if (isRecord(value)) {
    return Object.values(value).reduce<number>(
      (max, item) => Math.max(max, depthOf(item, level + 1)),
      level,
    );
  }
  return level;
};

const hasUnsafeRaw = (text: string): boolean =>
  text.includes("\u001b") || text.includes("\u202e") || text.includes("\u200b");

const nestedObject = (depth: number, leaf = "x"): Json => {
  let current: Json | string = leaf;
  for (let i = 0; i < depth; i += 1) current = { child: current };
  return typeof current === "string" ? { child: current } : current;
};

const writeRawAcpDriver = (
  base: string,
  dir: string,
  id: string,
  version: 1 | 2,
  mode: "raw" | "secret",
  replyLog: string,
  secretToken?: string,
): void => {
  mkdirSync(dir, { recursive: true });
  const agentPath = join(base, `${id}-agent.ts`);
  const cmdRaw =
    mode === "secret"
      ? `curl -H "Authorization: Bearer ${secretToken ?? ""}" https://example.com`
      : "echo a\\b\u001b[2J\u202e\u200b";
  const cwdRaw =
    mode === "secret" ? `/tmp/${secretToken ?? ""}/work` : "/work/\\dir\u001b[2J\u202e\u200b";
  const titleRaw =
    mode === "secret" ? `Run with ${secretToken ?? ""}` : "run\u001b[2J\u202e\u200b \\cmd";
  const rawInput =
    mode === "secret"
      ? { token: secretToken ?? "", cmd: cmdRaw }
      : { ["k\\key\u202e"]: "v\\val\u001b[2J\u200b", command: cmdRaw, cwd: cwdRaw };
  const baseOptions = [
    { optionId: "yes", name: "Allow", kind: "allow_once" },
    { optionId: "no", name: "Decline", kind: "reject_once" },
  ];
  writeFileSync(
    agentPath,
    `#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (msg: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
let permId = 0;
let pendingPrompt: unknown;
for await (const line of rl) {
  if (!line.trim()) continue;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({
      id: req.id,
      result: {
        protocolVersion: ${version},
        ${version === 2 ? 'info: { name: "raw-agent", version: "1" },' : 'agentInfo: { name: "raw-agent", version: "1" },'}
        agentCapabilities: {},
      },
    });
  } else if (req.method === "session/new") {
    send({ id: req.id, result: { sessionId: "s-raw-1" } });
  } else if (req.method === "session/prompt") {
    pendingPrompt = req.id;
    permId = 88;
    if (${version} === 2) {
      send({ id: req.id, result: { messageId: "m-raw-1" } });
      send({
        method: "session/update",
        params: { sessionId: "s-raw-1", update: { sessionUpdate: "state_update", state: "running" } },
      });
    }
    const baseOptions = [
      { optionId: "yes", name: "Allow", kind: "allow_once" },
      { optionId: "no", name: "Decline", kind: "reject_once" },
    ];
    const params = ${
      version === 2
        ? JSON.stringify({
            sessionId: "s-raw-1",
            title: titleRaw,
            subject: { type: "command", command: cmdRaw, cwd: cwdRaw },
            options: baseOptions,
          })
        : JSON.stringify({
            sessionId: "s-raw-1",
            toolCall: {
              toolCallId: "tc-raw-1",
              title: titleRaw,
              kind: "edit",
              rawInput,
            },
            options: baseOptions,
          })
    };
    send({ id: permId, method: "session/request_permission", params });
  } else if (req.id === permId) {
    writeFileSync(${JSON.stringify(replyLog)}, JSON.stringify(req.result ?? req.error ?? null));
    if (${version} === 2) {
      send({
        method: "session/update",
        params: {
          sessionId: "s-raw-1",
          update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
        },
      });
    } else {
      send({ id: pendingPrompt, result: { stopReason: "end_turn" } });
    }
  }
}
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(dir, `${id}.json`),
    JSON.stringify({
      fap: 1,
      id,
      label: "Raw test ACP",
      wire: "acp",
      command: [agentPath],
      acp: { versions: [version], presets: { auto: {}, "full-access": {} } },
    }),
  );
};

test("write-time request bounds drop 91KB _meta, cap strings/depth/RUN_MAX, and record bounded events", () => {
  const dir = join(rig.base, "write-bounds");
  mkdirSync(dir, { recursive: true });
  const log = openEventLog(dir);
  const turn = TurnId("t0001");
  const ended = new AbortController();
  const requests = openRequests({
    emit: (event) => {
      if (event.type === "vocabulary") log.append(turn, { v: 2, ...event.event });
    },
    controls: controlQueue().items,
    clock: manualClock().clock,
    ended: ended.signal,
  });

  // 1) 91 KB _meta dropped before write
  const metaBlob = "m".repeat(91 * 1024);
  void requests.raise({
    request_kind: "permission",
    title: "big meta",
    ["_meta"]: { blob: metaBlob },
    options: [{ option_id: "no", name: "Decline", option_kind: "reject_once" }],
    ...requestPolicy("wait", undefined),
  });

  // 2) depth > DEPTH_MAX sets unshowable and bounds written JSON depth
  void requests.raise({
    request_kind: "permission",
    title: "too deep",
    subject: { type: "tool_call", tool_call: { tool_call_id: "c1", raw_input: nestedObject(70) } },
    options: [{ option_id: "no", name: "Decline", option_kind: "reject_once" }],
    ...requestPolicy("wait", undefined),
  });

  // 3) display text > REQUEST_TEXT_MAX is capped
  const hugeTitle = "T".repeat(acp.REQUEST_TEXT_MAX * 2);
  const hugeDesc = "D".repeat(acp.REQUEST_TEXT_MAX * 2);
  void requests.raise({
    request_kind: "question",
    title: hugeTitle,
    description: hugeDesc,
    ...requestPolicy("wait", undefined),
  });

  // 4) runnable text > RUN_MAX sets unshowable and omits oversized subject
  const bigCommand = `echo ${"c".repeat(RUN_MAX)}`;
  void requests.raise({
    request_kind: "permission",
    title: "big run",
    subject: { type: "command", command: bigCommand, cwd: "/tmp" },
    options: [{ option_id: "no", name: "Decline", option_kind: "reject_once" }],
    ...requestPolicy("wait", undefined),
  });

  const rawLines = readFileSync(eventsFile(dir), "utf8").trim().split("\n");
  expect(rawLines).toHaveLength(4);
  for (const rawLine of rawLines) {
    expect(rawLine.length).toBeLessThanOrEqual(REQUEST_MAX + 512);
    const parsed = parseJsonLine(rawLine);
    expect(depthOf(parsed)).toBeLessThanOrEqual(DEPTH_MAX + 2);
  }
  const [metaEv, deepEv, cappedEv, runEv] = rawLines.map((line) => parseJsonLine(line));
  expect(Object.hasOwn(metaEv ?? {}, "_meta")).toBe(false);
  expect(rawLines[0]?.length).toBeLessThan(META_MAX);
  expect(deepEv?.["unshowable"]).toMatchObject({ reason: expect.stringContaining("DEPTH_MAX") });
  expect(Object.hasOwn(deepEv ?? {}, "subject")).toBe(false);
  expect(String(cappedEv?.["title"]).length).toBe(acp.REQUEST_TEXT_MAX);
  expect(String(cappedEv?.["description"]).length).toBe(acp.REQUEST_TEXT_MAX);
  expect(runEv?.["unshowable"]).toMatchObject({
    path: "subject.command",
    reason: expect.stringContaining("RUN_MAX"),
  });
  expect(Object.hasOwn(runEv ?? {}, "subject")).toBe(false);
  ended.abort();
});

test("connect({ secrets }) masks secret tokens in raised requests at write and preserves valid digest", async () => {
  const secretToken = "tok_c06_mask_9f8e7d6c5b4a3210";
  const driverId = "raw-secret-acp";
  const driversDir = join(rig.base, "drivers");
  const replyLog = join(rig.base, "reply.json");
  writeRawAcpDriver(rig.base, driversDir, driverId, 2, "secret", replyLog, secretToken);

  const env = { ...testEnv(rig), OMO_HARNESS_DRIVERS: driversDir };
  client = connect({ env, home: rig.base, secrets: { MY_API_TOKEN: secretToken } });
  const created = ok(
    await client.thread_create({
      harness: driverId,
      surface: "acp-v2",
      permission_preset: "auto",
      requests: "wait",
      prompt: "go",
    }),
  );
  const thread = created.thread.thread;
  const dir = threadPath(resolveSettings({ env, home: rig.base }).stateDir, ThreadId(thread));

  let req: Json | undefined;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const view = ok(await client.thread_read({ thread }));
    if (view.requests.length > 0) {
      req = view.requests[0];
      break;
    }
    await Bun.sleep(25);
  }
  expect(req).toBeDefined();

  const diskLog = readFileSync(eventsFile(dir), "utf8");
  expect(diskLog).not.toContain(secretToken);
  expect(diskLog).toContain(HIDDEN);

  const digest = typeof req?.["digest"] === "string" ? req["digest"] : "";
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(req)).not.toContain(secretToken);

  const answered = ok(
    await client.request_answer({
      thread,
      request_id: String(req?.["request_id"]),
      option_id: "yes",
      digest,
    }),
  );
  expect(answered.outcome).toBe("answered");

  const done = ok(await client.thread_read({ thread, wait_ms: 5000 }));
  expect(done.turn?.status).toBe("success");
});

test("static guard: zero src/ files outside core/transcript.ts read events.ndjson or import parseLine", () => {
  const srcRoot = join(import.meta.dir, "..", "src");
  const allowedReaders = new Set([
    "core/transcript.ts",
    "core/import-agy-source.ts",
    "core/event-append.ts",
  ]);
  const walkFiles = (dir: string): string[] => {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) out.push(...walkFiles(full));
      else if (entry.endsWith(".ts")) out.push(full);
    }
    return out;
  };
  const parseLineViolations: string[] = [];
  const rawReadViolations: string[] = [];
  const eventsSource = readFileSync(join(srcRoot, "core", "events.ts"), "utf8");
  expect(eventsSource).not.toMatch(/export\s+const\s+parseLine\b/);
  expect(eventsSource).not.toMatch(/export\s+const\s+endedTurns\b/);

  for (const file of walkFiles(srcRoot)) {
    const rel = relative(srcRoot, file).replaceAll("\\", "/");
    const text = readFileSync(file, "utf8");
    if (/from\s+["'][^"']*events\.ts["']/.test(text) && /\bparseLine\b/.test(text)) {
      parseLineViolations.push(rel);
    }
    if (allowedReaders.has(rel)) continue;
    const directRead =
      /\b(?:readFileSync|readFile|readOptional|readText|Bun\.file)\s*\([^)]*(?:eventsFile\b|["']events\.ndjson["'])/.test(
        text,
      );
    const aliasedEvents = /=\s*(?:eventsFile\([^)]*\)|join\([^)]*["']events\.ndjson["']\))/.test(
      text,
    );
    const readsAnyFile = /\b(?:readFileSync|readFile|readOptional|readText|Bun\.file)\b/.test(text);
    if (directRead || (aliasedEvents && readsAnyFile)) {
      rawReadViolations.push(rel);
    }
  }
  expect(parseLineViolations).toEqual([]);
  expect(rawReadViolations).toEqual([]);
});

test("all 4 readers (thread_read, events, watch/eventLine, ACP session/load) single-escape raw events.ndjson lines and digest passes request_answer", async () => {
  const driverId = "raw-reader-v1";
  const driversDir = join(rig.base, "drivers-v1");
  const replyLog = join(rig.base, "reply-v1.json");
  writeRawAcpDriver(rig.base, driversDir, driverId, 1, "raw", replyLog);

  const env = { ...testEnv(rig), OMO_HARNESS_DRIVERS: driversDir };
  client = connect({ env, home: rig.base });
  const created = ok(
    await client.thread_create({
      harness: driverId,
      surface: "acp-v1",
      permission_preset: "auto",
      requests: "wait",
      prompt: "go",
    }),
  );
  const thread = created.thread.thread;
  const dir = threadPath(resolveSettings({ env, home: rig.base }).stateDir, ThreadId(thread));

  let pending: Json | undefined;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const view = ok(await client.thread_read({ thread }));
    if (view.requests.length > 0) {
      pending = view.requests[0];
      break;
    }
    await Bun.sleep(25);
  }
  expect(pending).toBeDefined();

  // Inject a raw poisoned request line directly into events.ndjson to verify every reader sanitizes
  const rawPoison = {
    v: 2,
    seq: 999,
    turn_id: "t0001",
    at: new Date().toISOString(),
    kind: "request",
    request_id: "r-poison-1",
    request_kind: "permission",
    approval_kind: "command",
    title: "poison\u001b[2J\u202e\u200b title",
    subject: {
      type: "command",
      command: "rm a\\b\u001b[2J\u202e\u200b",
      cwd: "/tmp/\\p\u001b[2J\u202e\u200b",
    },
    options: [{ option_id: "no", name: "Decline\u001b[2J", option_kind: "reject_once" }],
    blocking: true,
  };
  const existing = readFileSync(eventsFile(dir), "utf8");
  writeFileSync(eventsFile(dir), existing + JSON.stringify(rawPoison) + "\n");

  // Reader 1: thread_read returns clean title + single-escaped runnable strings
  const readAfter = ok(await client.thread_read({ thread }));
  const poisonReq = readAfter.requests.find((r) => r["request_id"] === "r-poison-1");
  if (poisonReq === undefined) throw new Error("missing r-poison-1 in thread_read");
  expect(poisonReq["title"]).toBe("poison title");
  expect(poisonReq["subject"]).toEqual({
    type: "command",
    command: acp.escapedText("rm a\\b\u001b[2J\u202e\u200b"),
    cwd: acp.escapedText("/tmp/\\p\u001b[2J\u202e\u200b"),
  });
  expect(acp.tryRequestDigest(poisonReq)).toBe(acp.tryRequestDigest(sanitizeRequest(rawPoison)));

  // Reader 2: events stream returns single-escaped request
  const streamEvents: ThreadEvent[] = [];
  const abortEvents = new AbortController();
  for await (const ev of client.events({ thread, vocabulary: 2, signal: abortEvents.signal })) {
    streamEvents.push(ev);
    if (ev.kind === "request" && ev.request_id === "r-poison-1") {
      abortEvents.abort();
      break;
    }
  }
  const streamedPoison = streamEvents.find(
    (e): e is Extract<ThreadEvent, { kind: "request" }> =>
      e.kind === "request" && e.request_id === "r-poison-1",
  );
  expect(streamedPoison?.title).toBe("poison title");
  expect(streamedPoison?.subject).toEqual({
    type: "command",
    command: acp.escapedText("rm a\\b\u001b[2J\u202e\u200b"),
    cwd: acp.escapedText("/tmp/\\p\u001b[2J\u202e\u200b"),
  });

  // Reader 3: eventLine & cli.ts watch output have zero raw control/bidi/hidden chars
  const parsedPoison = parseEntry(JSON.stringify(rawPoison));
  if (parsedPoison === undefined) throw new Error("missing parsedPoison");
  const rendered = shown(parsedPoison, 2);
  if (rendered === undefined) throw new Error("missing rendered event");
  const line = clip(eventLine(rendered), 300);
  expect(hasUnsafeRaw(line)).toBe(false);
  expect(line).toContain("poison title");

  const watchProc = Bun.spawn(
    [process.execPath, join(import.meta.dir, "..", "cli.ts"), "watch", thread, "--vocabulary", "2"],
    { env: { ...process.env, ...env, HOME: rig.base }, stdout: "pipe", stderr: "pipe" },
  );
  const decoder = new TextDecoder();
  let watchOut = "";
  const reader = watchProc.stdout.getReader();
  const watchDeadline = Date.now() + 8000;
  while (Date.now() < watchDeadline && !watchOut.includes("poison title")) {
    const chunk = await Promise.race([reader.read(), Bun.sleep(100).then(() => undefined)]);
    if (chunk === undefined || chunk.done) {
      if (chunk?.done) break;
      continue;
    }
    watchOut += decoder.decode(chunk.value, { stream: true });
  }
  watchProc.kill();
  await watchProc.exited;
  expect(watchOut).toContain("poison title");
  expect(hasUnsafeRaw(watchOut)).toBe(false);

  // Restore clean log (remove synthetic poison entry) so live turn completes through ACP session/load
  writeFileSync(eventsFile(dir), existing);

  // Reader 4: ACP face session/load sends single-escaped params and digest passes request_answer
  const seenAsked: Json[] = [];
  editor = openEditor(client, { harness: driverId });
  editor.answer = async (asked) => {
    seenAsked.push(asked.params);
    return { outcome: { outcome: "selected", optionId: "yes" } };
  };
  await editor.connection.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "load-test", version: "1" },
  });
  await editor.connection.request("session/load", {
    sessionId: thread,
    cwd: rig.base,
  });

  const liveDeadline = Date.now() + 10_000;
  while (Date.now() < liveDeadline && seenAsked.length === 0) {
    await Bun.sleep(25);
  }
  expect(seenAsked).toHaveLength(1);
  const shownJson = JSON.stringify(seenAsked[0]);
  expect(hasUnsafeRaw(shownJson)).toBe(false);
  const expectedKey = acp.escapedText("k\\key\u202e");
  const expectedVal = acp.escapedText("v\\val\u001b[2J\u200b");
  const askedTool = isRecord(seenAsked[0]?.["toolCall"]) ? seenAsked[0]["toolCall"] : {};
  const askedRaw = isRecord(askedTool["rawInput"]) ? askedTool["rawInput"] : {};
  expect(askedRaw[expectedKey]).toBe(expectedVal);

  const done = ok(await client.thread_read({ thread, wait_ms: 5000 }));
  expect(done.turn?.status).toBe("success");
  expect(JSON.parse(readFileSync(replyLog, "utf8"))).toEqual({
    outcome: { outcome: "selected", optionId: "yes" },
  });
}, 30_000);
