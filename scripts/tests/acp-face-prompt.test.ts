import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { acp, type Harness } from "../sdk.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { AcpError } from "../src/wire/acp/jsonrpc.ts";
import { clientFor, ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { openEditor, updatesOf, type Editor } from "./support/acp-editor.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A turn through the agent face (plan 5.8): session/prompt is thread_send with the editor's
// blocks, the thread's events reach the editor as session/update, and the reply carries the stop
// reason (v1) or names the user message while state updates say when the turn ends (v2). A load
// replays the thread's own log; cancel interrupts; a disconnect interrupts the turns it started.

let rig: Rig;
let client: Harness;
let editor: Editor;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
  editor = openEditor(client, { harness: "echo" });
});

afterEach(async () => {
  await editor.disconnect();
  rig.release();
  await quietAll(client);
  rig.dispose();
});

const V1 = { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "ed", version: "1" } };
const V2 = { protocolVersion: 2, info: { name: "ed", version: "1" }, capabilities: {} };

const open = async (on: Editor, init: Readonly<Record<string, unknown>>): Promise<string> => {
  await on.connection.request("initialize", init);
  const made = await on.connection.request("session/new", { cwd: rig.base, mcpServers: [] });
  return String(made["sessionId"]);
};

const text = (said: string) => [{ type: "text", text: said }];
// The echo harness answers what it read on stdin: a prompt of blocks, as their JSON.
const echoed = (said: string) => `echo: ${JSON.stringify({ message: said, content: text(said) })}`;

test("v1: the answer arrives as updates and the reply carries end_turn", async () => {
  const session = await open(editor, V1);
  const replied = await editor.connection.request("session/prompt", {
    sessionId: session,
    prompt: text("hi"),
  });
  expect(replied).toEqual({ stopReason: "end_turn" });
  expect(updatesOf(editor, session)).toContainEqual({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: echoed("hi") },
  });
});

test("the editor's blocks reach the harness as FAP content", async () => {
  const session = await open(editor, V1);
  const link = { type: "resource_link", uri: "file:///w/a.md", name: "a", mimeType: "text/plain" };
  await editor.connection.request("session/prompt", {
    sessionId: session,
    prompt: [...text("read"), link],
  });
  const stdin = rig.fake().find((line) => line.kind === "stdin" && line.text.includes("content"));
  expect(JSON.parse(stdin?.text ?? "{}")).toMatchObject({
    content: [
      { type: "text", text: "read" },
      { type: "resource_link", uri: "file:///w/a.md", name: "a", mime_type: "text/plain" },
    ],
  });
});

test("v1: a block of a type v1 does not define is refused -32602, and nothing reaches the harness", async () => {
  const session = await open(editor, V1);
  const before = rig.fake().length;
  const failed = await editor.connection
    .request("session/prompt", {
      sessionId: session,
      prompt: [...text("look"), { type: "_vendor_card", cardId: "c-1" }],
    })
    .then(
      () => undefined,
      (error: unknown) => (error instanceof AcpError ? error.code : -1),
    );
  expect(failed).toBe(-32602);
  expect(
    rig
      .fake()
      .slice(before)
      .filter((line) => line.kind === "stdin"),
  ).toEqual([]);
});

test("session/cancel interrupts the running turn, whose reply is cancelled", async () => {
  const session = await open(editor, V1);
  rig.hold();
  const replied = editor.connection.request("session/prompt", {
    sessionId: session,
    prompt: text("wait"),
  });
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  editor.connection.notify("session/cancel", { sessionId: session });
  expect(await replied).toEqual({ stopReason: "cancelled" });
});

test("v2: the reply names the user message, and state updates bracket the turn", async () => {
  const session = await open(editor, V2);
  const replied = await editor.connection.request("session/prompt", {
    sessionId: session,
    prompt: text("hi"),
  });
  expect(typeof replied["messageId"]).toBe("string");
  await editor.until(
    (update) => update["sessionUpdate"] === "state_update" && update["state"] === "idle",
  );
  const seen = updatesOf(editor, session).map((update) =>
    update["sessionUpdate"] === "state_update"
      ? `state ${String(update["state"])}`
      : update["sessionUpdate"],
  );
  expect(seen).toEqual(["state running", "agent_message_chunk", "state idle"]);
  expect(updatesOf(editor, session).at(-1)).toEqual({
    sessionUpdate: "state_update",
    state: "idle",
    stopReason: "end_turn",
  });
  const chunk = updatesOf(editor, session).find(
    (u) => u["sessionUpdate"] === "agent_message_chunk",
  );
  expect(typeof chunk?.["messageId"]).toBe("string");
});

test("v1: a load replays the thread's prompts and answers before its reply, then the session goes on", async () => {
  const session = await open(editor, V1);
  await editor.connection.request("session/prompt", { sessionId: session, prompt: text("one") });
  await editor.disconnect();
  editor = openEditor(client, { harness: "echo" });
  await editor.connection.request("initialize", V1);
  const loaded = await editor.connection.request("session/load", {
    sessionId: session,
    cwd: rig.base,
    mcpServers: [],
  });
  expect(loaded).toMatchObject({ modes: { currentModeId: "full-access" } });
  expect(updatesOf(editor, session)).toEqual([
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "one" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: echoed("one") } },
  ]);
  const next = await editor.connection.request("session/prompt", {
    sessionId: session,
    prompt: text("two"),
  });
  expect(next).toEqual({ stopReason: "end_turn" });
});

test("v2: a resume from the start replays, ends with replay_complete, then reports idle", async () => {
  const session = await open(editor, V2);
  await editor.connection.request("session/prompt", { sessionId: session, prompt: text("one") });
  await editor.until((update) => update["state"] === "idle");
  await editor.disconnect();
  editor = openEditor(client, { harness: "echo" });
  await editor.connection.request("initialize", V2);
  await editor.connection.request("session/resume", {
    sessionId: session,
    cwd: rig.base,
    replayFrom: { type: "start" },
  });
  const kinds = updatesOf(editor, session).map((update) => update["sessionUpdate"]);
  expect(kinds).toEqual([
    "user_message_chunk",
    "state_update",
    "agent_message_chunk",
    "state_update",
    "replay_complete",
    "state_update",
  ]);
  expect(updatesOf(editor, session).at(-1)).toEqual({
    sessionUpdate: "state_update",
    state: "idle",
  });
});

test("a disconnect interrupts the turns the face started; --keep-running leaves them", async () => {
  const session = await open(editor, V1);
  rig.hold();
  void editor.connection
    .request("session/prompt", { sessionId: session, prompt: text("a") })
    .catch(() => {});
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  await editor.disconnect();
  const interrupted = ok(await client.thread_read({ thread: session, wait_ms: WAIT_MS }));
  expect(interrupted.turn?.status).toBe("interrupted");

  editor = openEditor(client, { harness: "echo", keep_running: true });
  const kept = await open(editor, V1);
  rmSync(rig.held, { force: true });
  void editor.connection
    .request("session/prompt", { sessionId: kept, prompt: text("b") })
    .catch(() => {});
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  await editor.disconnect();
  rig.release();
  const finished = ok(await client.thread_read({ thread: kept, wait_ms: WAIT_MS }));
  expect(finished.turn?.status).toBe("success");
});

test("an editor that goes while its prompt is still being sent has that turn stopped", async () => {
  const session = await open(editor, V1);
  rig.hold();
  void editor.connection
    .request("session/prompt", { sessionId: session, prompt: text("a") })
    .catch(() => {});
  await editor.disconnect();
  // Stopped whichever state it was in when the editor went: withdrawn while still queued, or
  // interrupted once it ran.
  const read = ok(await client.thread_read({ thread: session, wait_ms: WAIT_MS }));
  expect(["canceled", "interrupted"]).toContain(read.turn?.status ?? "none");
});

const CLI = join(import.meta.dir, "..", "cli.ts");

// A face process ended by a signal, as an editor ends a child that does not exit by itself.
for (const signal of ["SIGTERM", "SIGHUP"] as const)
  test(`a face ended with ${signal} interrupts the turn it started`, async () => {
    const face = Bun.spawn([process.execPath, CLI, "acp", "--harness", "echo"], {
      env: testEnv(rig),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    const replies = new Map<unknown, (frame: Record<string, unknown>) => void>();
    void (async () => {
      for await (const frame of acp.readFrames(face.stdout)) replies.get(frame["id"])?.(frame);
    })();
    const call = (id: number, method: string, params: unknown) => {
      const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
      replies.set(id, resolve);
      void face.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      void face.stdin.flush();
      return promise;
    };
    await call(1, "initialize", V1);
    const made = await call(2, "session/new", { cwd: rig.base, mcpServers: [] });
    const result = made["result"];
    const session = String(
      typeof result === "object" && result !== null ? Reflect.get(result, "sessionId") : "",
    );
    rig.hold();
    void call(3, "session/prompt", { sessionId: session, prompt: text("a") });
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
    face.kill(signal);
    await face.exited;
    const read = ok(await client.thread_read({ thread: session, wait_ms: WAIT_MS }));
    expect(read.turn?.status).toBe("interrupted");
  });
