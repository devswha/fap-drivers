import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acp, type Harness } from "../sdk.ts";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { APPROVAL_KINDS, decide, type ApprovalKind } from "../src/driver-kit/approvals.ts";
import { setCeilings } from "./support/ceilings.ts";
import { clientFor, ok, quietAll, testEnv } from "./support/client.ts";
import { openEditor, type Asked, type Editor } from "./support/acp-editor.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The face's half of R04-REQUESTS over the echo harness in approve mode, which asks one approval
// of each kind in turn: a session waits for the editor, each request reaches it as
// session/request_permission, the option it selects is what the harness reads, and a request
// another caller answers first is withdrawn from the editor with $/cancel_request.

const ECHO_DRIVER = join(import.meta.dir, "support", "echo-driver.ts");

let rig: Rig;
let client: Harness;
let editor: Editor;

beforeEach(() => {
  rig = makeRig();
  rig.set(KIT_ENV.mode, "approve");
  client = clientFor(rig);
  const drivers = testEnv(rig)["FAP_DRIVERS_PATH"] ?? "";
  writeFileSync(
    join(drivers, "asks.ts"),
    `export { driverRpcAsks as driver } from ${JSON.stringify(ECHO_DRIVER)};\n`,
  );
  editor = openEditor(client, { harness: "echo-rpc-asks" });
});

afterEach(async () => {
  await editor.disconnect();
  await quietAll(client);
  rig.dispose();
});

const decisions = () =>
  readFileSync(process.env[KIT_ENV.record] ?? "", "utf8")
    .split("\n")
    .filter((line) => line.includes('"approval"'))
    .map((line) => JSON.parse(line));

const kindOf = (asked: Asked): string => {
  const said = asked.params["toolCall"] ?? asked.params;
  return typeof said === "object" && said !== null && "title" in said ? String(said.title) : "";
};

const start = async (init: Readonly<Record<string, unknown>>): Promise<string> => {
  await editor.connection.request("initialize", init);
  const made = await editor.connection.request("session/new", { cwd: rig.base, mcpServers: [] });
  return String(made["sessionId"]);
};

const select = (optionId: string) =>
  Promise.resolve({ outcome: { outcome: "selected", optionId } });

const V1 = { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "e", version: "1" } };

// The turn ends, and the harness read a decline for every request the editor did not allow.
const declinedThrough = async (session: string) => {
  const replied = await editor.connection.request("session/prompt", {
    sessionId: session,
    prompt: [{ type: "text", text: "ask" }],
  });
  expect(replied).toEqual({ stopReason: "end_turn" });
  expect(decisions().map((line) => [line.request, line.decision])).toEqual(
    APPROVAL_KINDS.map((kind) => [kind, "decline"]),
  );
};

test("an editor that dismisses a request (cancelled) declines it, and the turn goes on", async () => {
  editor.answer = () => Promise.resolve({ outcome: { outcome: "cancelled" } });
  await declinedThrough(await start(V1));
});

test("an editor that serves no session/request_permission has each request declined", async () => {
  await declinedThrough(await start(V1));
  expect(editor.asked).toHaveLength(APPROVAL_KINDS.length);
});

test("an allow the host's preset ceiling refuses is declined instead", async () => {
  await editor.disconnect();
  editor = openEditor(client, { harness: "echo-rpc-asks", preset: "read-only" });
  setCeilings(rig.base, JSON.stringify({ preset_ceiling: "read-only" }));
  const session = await start(V1);
  editor.answer = () => select("allow");
  const replied = await editor.connection.request("session/prompt", {
    sessionId: session,
    prompt: [{ type: "text", text: "ask" }],
  });
  expect(replied).toEqual({ stopReason: "end_turn" });
  // A question grants nothing, so no ceiling refuses its answer (core/requests/request-answer.ts).
  const allowed = (kind: ApprovalKind) =>
    kind === "question" || decide("read-only", kind) === "allow";
  expect(decisions().map((line) => [line.request, line.decision])).toEqual(
    APPROVAL_KINDS.map((kind) => [kind, allowed(kind) ? "allow" : "decline"]),
  );
});

test("v1: each approval reaches the editor, and the option it selects is what the harness reads", async () => {
  editor.answer = (asked) => select(kindOf(asked).startsWith("command") ? "decline" : "allow");
  const session = await start({
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "e", version: "1" },
  });
  const replied = await editor.connection.request("session/prompt", {
    sessionId: session,
    prompt: [{ type: "text", text: "ask me" }],
  });
  expect(replied).toEqual({ stopReason: "end_turn" });
  expect(editor.asked).toHaveLength(APPROVAL_KINDS.length);
  expect(editor.asked[0]).toEqual({
    method: "session/request_permission",
    params: {
      sessionId: session,
      toolCall: { toolCallId: expect.any(String), title: "command approval" },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "decline", name: "Decline", kind: "reject_once" },
      ],
    },
  });
  expect(decisions().map((line) => [line.request, line.decision])).toEqual(
    APPROVAL_KINDS.map((kind) => [kind, kind === "command" ? "decline" : "allow"]),
  );
});

test("v2: a request names its title and options, and no tool call it does not have", async () => {
  editor.answer = () => select("allow");
  const session = await start({
    protocolVersion: 2,
    info: { name: "e", version: "1" },
    capabilities: {},
  });
  await editor.connection.request("session/prompt", {
    sessionId: session,
    prompt: [{ type: "text", text: "x" }],
  });
  await editor.until((update) => update["state"] === "idle");
  expect(editor.asked[0]).toEqual({
    method: "session/request_permission",
    params: {
      sessionId: session,
      title: "command approval",
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "decline", name: "Decline", kind: "reject_once" },
      ],
    },
  });
});

test("a request another caller answers first is withdrawn from the editor", async () => {
  const withdrawn = Promise.withResolvers<void>();
  let first = true;
  editor.answer = (_asked, signal) => {
    if (!first) return select("allow");
    first = false;
    signal.addEventListener("abort", () => withdrawn.resolve());
    return new Promise(() => {});
  };
  const session = await start({
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "e", version: "1" },
  });
  const replied = editor.connection.request("session/prompt", {
    sessionId: session,
    prompt: [{ type: "text", text: "ask" }],
  });
  for await (const event of client.events({ thread: session, vocabulary: 2 })) {
    if (event.kind !== "request") continue;
    ok(
      await client.request_answer({
        thread: session,
        request_id: event.request_id,
        option_id: "decline",
      }),
    );
    break;
  }
  await withdrawn.promise;
  expect(await replied).toEqual({ stopReason: "end_turn" });
  expect(decisions()[0]).toMatchObject({ request: "command", decision: "decline" });
});

test("a load asks the editor only for the requests still pending, never for answered ones", async () => {
  const done = ok(
    await client.thread_create({ harness: "echo-rpc-asks", cwd: rig.base, prompt: "ask" }),
  );
  ok(await client.thread_read({ thread: done.thread.thread, wait_ms: 15_000 }));
  const waiting = ok(
    await client.thread_create({
      harness: "echo-rpc-asks",
      cwd: rig.base,
      prompt: "ask",
      requests: "wait",
    }),
  );
  let first: string | undefined;
  for await (const event of client.events({ thread: waiting.thread.thread, vocabulary: 2 }))
    if (event.kind === "request") {
      first = event.request_id;
      break;
    }
  const asked = Promise.withResolvers<void>();
  editor.answer = () => {
    asked.resolve();
    return select("decline");
  };
  await editor.connection.request("initialize", V1);
  const base = { cwd: rig.base, mcpServers: [] };
  await editor.connection.request("session/load", { ...base, sessionId: done.thread.thread });
  expect(editor.asked).toEqual([]);
  await editor.connection.request("session/load", { ...base, sessionId: waiting.thread.thread });
  await asked.promise;
  const [only] = editor.asked;
  expect(Reflect.get(Reflect.get(only?.params ?? {}, "toolCall") ?? {}, "toolCallId")).toBe(first);
  ok(await client.thread_interrupt({ thread: waiting.thread.thread }));
});

// What a v1 editor shows of a command approval: v1 asks only about a tool call, so the command and
// its folder go on as that tool call's raw input, escaped, the way the person must read them.
test("v1: a command approval shows the command as the execute call's title, its folder and the request as content, escaped", async () => {
  const command = "rm -rf /tmp/x\u202e; echo done";
  // Set before a client and a face start, so the harness they start is handed them.
  await editor.disconnect();
  await quietAll(client);
  rig.set("FAKE_ECHO_COMMAND", command);
  rig.set("FAKE_ECHO_CWD", "/work/\u200bsite");
  client = clientFor(rig);
  editor = openEditor(client, { harness: "echo-rpc-asks" });
  editor.answer = () => select("decline");
  const session = await start(V1);
  await editor.connection.request("session/prompt", {
    sessionId: session,
    prompt: [{ type: "text", text: "ask" }],
  });
  // What the person sees: the command as the execute call's title (an editor draws it as the
  // command), the folder and then the request's own title as content, and the raw input.
  const shown = editor.asked.find((asked) => {
    const call = asked.params["toolCall"];
    return typeof call === "object" && call !== null && "kind" in call && call.kind === "execute";
  });
  expect(shown?.params["toolCall"]).toMatchObject({
    kind: "execute",
    title: acp.escapedText(command),
    content: [
      {
        type: "content",
        content: { type: "text", text: `Folder: \`${acp.escapedText("/work/\u200bsite")}\`` },
      },
      { type: "content", content: { type: "text", text: "Agent's title: `command approval`" } },
    ],
    locations: [{ path: acp.escapedText("/work/\u200bsite") }],
    rawInput: { command: acp.escapedText(command), cwd: acp.escapedText("/work/\u200bsite") },
  });
});
