import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Harness } from "../sdk.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { AcpError } from "../src/wire/acp/jsonrpc.ts";
import { clientFor, ok, quietAll } from "./support/client.ts";
import { openEditor, type Editor } from "./support/acp-editor.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The agent face's setup methods over the echo harness (plan 5.8): initialize negotiates v1 or
// v2, a session is a thread, list, close and delete map to the thread calls, and a method the face
// does not serve is -32601.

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
  await quietAll(client);
  rig.dispose();
});

const refusalOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof AcpError ? error.code : String(error)),
  );

const V1 = { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "ed", version: "1" } };
const V2 = { protocolVersion: 2, info: { name: "ed", version: "1" }, capabilities: {} };

test("v1: the highest version at or below the one asked, with capabilities from the harness", async () => {
  const answered = await editor.connection.request("initialize", V1);
  expect(answered).toMatchObject({
    protocolVersion: 1,
    agentInfo: { name: "fap-drivers" },
    authMethods: [],
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: false, audio: false, embeddedContext: false },
      sessionCapabilities: { list: {}, close: {}, resume: {}, delete: {} },
    },
  });
});

test("v2 is answered in its own shape, a newer version is answered 2, and 0 is -32022", async () => {
  expect(await editor.connection.request("initialize", V2)).toMatchObject({
    protocolVersion: 2,
    info: { name: "fap-drivers" },
    capabilities: { session: { delete: {}, prompt: { image: false } } },
  });
  expect(
    await editor.connection.request("initialize", { ...V2, protocolVersion: 9 }),
  ).toMatchObject({ protocolVersion: 2 });
  const refused = editor.connection.request("initialize", { ...V1, protocolVersion: 0 });
  expect(await refusalOf(refused)).toBe(-32022);
});

test("session/new creates a thread of the harness that waits for its requests to be answered", async () => {
  await editor.connection.request("initialize", V1);
  const made = await editor.connection.request("session/new", { cwd: rig.base, mcpServers: [] });
  const session = String(made["sessionId"]);
  const read = ok(await client.thread_read({ thread: session }));
  expect(read.thread).toMatchObject({ harness: "echo", cwd: rig.base, requests: "wait" });
  expect(made["modes"]).toMatchObject({
    currentModeId: read.thread.permission_preset,
    availableModes: expect.arrayContaining([{ id: "read-only", name: "read-only" }]),
  });
});

test("a preset the face was started with is the session's, and its mode", async () => {
  await editor.disconnect();
  editor = openEditor(client, { harness: "echo", preset: "read-only" });
  await editor.connection.request("initialize", V1);
  const made = await editor.connection.request("session/new", { cwd: rig.base, mcpServers: [] });
  const read = ok(await client.thread_read({ thread: String(made["sessionId"]) }));
  expect(read.thread.permission_preset).toBe("read-only");
  expect(made["modes"]).toMatchObject({ currentModeId: "read-only" });
});

test("session/list lists the harness's threads in a folder, a page at a time", async () => {
  await editor.disconnect();
  editor = openEditor(client, { harness: "echo", page_size: 2 });
  await editor.connection.request("initialize", V1);
  const made = [];
  for (const _ of [1, 2, 3])
    made.push(
      (await editor.connection.request("session/new", { cwd: rig.base, mcpServers: [] }))[
        "sessionId"
      ],
    );
  const first = await editor.connection.request("session/list", { cwd: rig.base });
  const listed = Array.isArray(first["sessions"]) ? first["sessions"] : [];
  expect(listed).toHaveLength(2);
  expect(listed[0]).toMatchObject({ cwd: rig.base });
  const rest = await editor.connection.request("session/list", {
    cwd: rig.base,
    cursor: first["nextCursor"],
  });
  const all = [...listed, ...(Array.isArray(rest["sessions"]) ? rest["sessions"] : [])];
  const order = (a: unknown, b: unknown) => String(a).localeCompare(String(b));
  expect(all.map((each) => each.sessionId).toSorted(order)).toEqual(made.toSorted(order));
  expect(rest["nextCursor"]).toBeUndefined();
  const elsewhere = await editor.connection.request("session/list", { cwd: "/nowhere" });
  expect(elsewhere["sessions"]).toEqual([]);
});

test("close lets the thread go and keeps it; delete closes it", async () => {
  await editor.connection.request("initialize", V1);
  const made = await editor.connection.request("session/new", { cwd: rig.base, mcpServers: [] });
  const session = String(made["sessionId"]);
  expect(await editor.connection.request("session/close", { sessionId: session })).toEqual({});
  expect(ok(await client.thread_read({ thread: session })).thread.status).toBe("idle");
  expect(await editor.connection.request("session/delete", { sessionId: session })).toEqual({});
  expect(ok(await client.thread_read({ thread: session })).thread.status).toBe("archived");
});

test("a session call before initialize is -32600, and a method the face does not serve -32601", async () => {
  expect(await refusalOf(editor.connection.request("session/new", { cwd: rig.base }))).toBe(-32600);
  await editor.connection.request("initialize", V1);
  expect(await refusalOf(editor.connection.request("fs/read_text_file", {}))).toBe(-32601);
  expect(await refusalOf(editor.connection.request("_vendor/thing", {}))).toBe(-32601);
  expect(
    await refusalOf(editor.connection.request("session/prompt", { sessionId: "nope", prompt: [] })),
  ).toBe(-32602);
});

test("a session id is a whole thread id of this harness: a name, an address or another harness is refused", async () => {
  const mine = ok(
    await client.thread_create({ harness: "echo", cwd: rig.base, name: "named", prompt: "x" }),
  );
  const theirs = ok(await client.thread_create({ harness: "listed", cwd: rig.base, prompt: "x" }));
  for (const thread of [mine.thread.thread, theirs.thread.thread])
    ok(await client.thread_read({ thread, wait_ms: 15_000 }));
  await editor.connection.request("initialize", V1);
  const base = { cwd: rig.base, mcpServers: [] };
  expect(
    await refusalOf(editor.connection.request("session/load", { ...base, sessionId: "named" })),
  ).toBe(-32602);
  const address = `local/${mine.thread.thread}`;
  expect(
    await refusalOf(editor.connection.request("session/load", { ...base, sessionId: address })),
  ).toBe(-32602);
  for (const method of ["session/load", "session/resume", "session/close", "session/delete"])
    expect([
      method,
      await refusalOf(
        editor.connection.request(method, { ...base, sessionId: theirs.thread.thread }),
      ),
    ]).toEqual([method, -32002]);
  expect(ok(await client.thread_read({ thread: theirs.thread.thread })).thread.status).toBe("idle");
  expect(
    await editor.connection.request("session/load", { ...base, sessionId: mine.thread.thread }),
  ).toMatchObject({ modes: {} });
});

test("v2 has no session/load, and MCP servers or a system prompt the face cannot pass on are refused", async () => {
  await editor.connection.request("initialize", V2);
  expect(
    await refusalOf(editor.connection.request("session/load", { sessionId: "x", cwd: rig.base })),
  ).toBe(-32601);
  const server = { name: "s", command: "true", args: [], env: [] };
  expect(
    await refusalOf(
      editor.connection.request("session/new", { cwd: rig.base, mcpServers: [server] }),
    ),
  ).toBe(-32602);
  expect(
    await refusalOf(
      editor.connection.request("session/new", { cwd: rig.base, systemPrompt: { text: "x" } }),
    ),
  ).toBe(-32602);
});

test("closing a session interrupts its running turn", async () => {
  await editor.connection.request("initialize", V1);
  const made = await editor.connection.request("session/new", { cwd: rig.base, mcpServers: [] });
  const session = String(made["sessionId"]);
  rig.hold();
  void editor.connection
    .request("session/prompt", { sessionId: session, prompt: [{ type: "text", text: "a" }] })
    .catch(() => {});
  expect(await waitForFile(rig.held, 15_000)).toBe(true);
  await editor.connection.request("session/close", { sessionId: session });
  rig.release();
  expect(ok(await client.thread_read({ thread: session, wait_ms: 15_000 })).turn?.status).toBe(
    "interrupted",
  );
});

test("a session id that is not a bare thread id is refused before the host is asked anything", async () => {
  const asked: string[] = [];
  const counted = {
    call: (op: string, params: Readonly<Record<string, unknown>>) => {
      asked.push(op);
      return client.call(op, params);
    },
    events: client.events,
  };
  await editor.disconnect();
  editor = openEditor(counted, { harness: "echo" });
  await editor.connection.request("initialize", V1);
  const before = asked.length;
  const id = "01a23000-0000-7000-8000-000000000000";
  const base = { cwd: rig.base, mcpServers: [] };
  for (const sessionId of [`no-such-machine/${id}`, "a-name", `${id}x`])
    for (const method of ["session/load", "session/resume", "session/close", "session/delete"])
      expect([
        method,
        sessionId,
        await refusalOf(editor.connection.request(method, { ...base, sessionId })),
      ]).toEqual([method, sessionId, -32602]);
  expect(asked.slice(before)).toEqual([]);
});

test("an entity cancel and a sign-in reach their calls: a well-formed cancel of an idle session is not found, a harness without sign-in refuses", async () => {
  await editor.connection.request("initialize", V1);
  const made = await editor.connection.request("session/new", { cwd: rig.base, mcpServers: [] });
  const sessionId = String(made["sessionId"]);
  expect(
    await refusalOf(editor.connection.request("tool_call/cancel", { sessionId, toolCallId: "c1" })),
  ).toBe(-32002);
  expect(
    await refusalOf(editor.connection.request("terminal/cancel", { sessionId, terminalId: "t1" })),
  ).toBe(-32002);
  expect(await refusalOf(editor.connection.request("authenticate", { methodId: "m" }))).toBe(
    -32601,
  );
  expect(await refusalOf(editor.connection.request("logout", {}))).toBe(-32601);
});
