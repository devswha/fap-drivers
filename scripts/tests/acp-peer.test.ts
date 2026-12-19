import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRecord } from "../src/core/disk/files.ts";
import { openRequests } from "../src/core/requests/requests.ts";
import type { VocabularyBody } from "../src/core/events/vocabulary.ts";
import type { Preset } from "../src/driver-kit/capabilities.ts";
import type { HarnessEvent, RequestsSetting, ThreadContext } from "../src/driver-kit/contract.ts";
import type { Frame, Peer } from "../src/driver-kit/specs.ts";
import type { AcpBlock } from "../src/driver-kit/fap-spec.ts";
import type { AcpVersion } from "../src/wire/acp/capabilities.ts";
import { acpPeer, servedClient } from "../src/wire/acp/peer.ts";
import { controlQueue } from "./support/control-queue.ts";
import { manualClock } from "./support/scripted-rpc.ts";

// The host's peer on the ACP wire (plan 5.4, 5.6; clauses A07, A08, A09, A10 at unit level): what
// it declares per preset, and how it answers each request of the agent's. A permission and an
// elicitation are requests (core/requests/requests.ts) that a caller or the preset answers; a method the
// host did not declare is never served.

let work: string;
let events: HarnessEvent[];
let current: Peer | undefined;
beforeEach(() => {
  work = realpathSync(mkdtempSync(join(tmpdir(), "acp-peer-")));
  writeFileSync(join(work, "a.txt"), "alpha\n");
  events = [];
});
afterEach(async () => {
  await current?.close();
  current = undefined;
  rmSync(work, { recursive: true, force: true });
});

const thread = (preset: Preset, requests?: RequestsSetting): ThreadContext => ({
  thread: "t",
  binary: "agent",
  cwd: work,
  model: "default",
  preset,
  add_dirs: [],
  extra_args: [],
  env: { PATH: process.env["PATH"] },
  hide: [],
  ...(requests === undefined ? {} : { requests }),
});

const start = (
  preset: Preset,
  requests?: RequestsSetting,
  block: AcpBlock = {},
  version: AcpVersion = "v1",
) => {
  const controls = controlQueue();
  const ended = new AbortController();
  const time = manualClock();
  const tell = (event: HarnessEvent) => events.push(event);
  const opened = openRequests({
    emit: tell,
    controls: controls.items,
    clock: time.clock,
    ended: ended.signal,
  });
  const made = acpPeer(
    block,
    version,
  )({
    thread: thread(preset, requests),
    ask: () => Promise.reject(new Error("the peer asks the agent nothing")),
    notify: () => undefined,
    tell,
    raise: opened.raise,
    controls: (async function* () {})(),
    ended: new AbortController().signal,
  });
  current = made;
  return { peer: made, controls, ended, time };
};

const told = (): VocabularyBody[] =>
  events.flatMap((event) => (event.type === "vocabulary" ? [event.event] : []));
const notices = (): string[] =>
  events.flatMap((event) => (event.type === "notice" ? [event.text] : []));

const call = (id: string, method: string, params: Record<string, unknown>): Frame => ({
  jsonrpc: "2.0",
  id,
  method,
  params: { sessionId: "s", ...params },
});

const OPTIONS = [
  { optionId: "once", name: "Allow once", kind: "allow_once" },
  { optionId: "always", name: "Always", kind: "allow_always" },
  { optionId: "no", name: "Reject", kind: "reject_once" },
];
const permission = (id: string, kind: string) =>
  call(id, "session/request_permission", {
    toolCall: { toolCallId: "tc1", title: `a ${kind}`, kind },
    options: OPTIONS,
  });

test("the host declares a file write only where the preset allows a file change, and a terminal only where it allows a command", () => {
  const base = { elicitation: { form: {}, url: {} }, auth: { terminal: true } };
  expect(servedClient({}, "full-access", "v1")).toEqual({
    ...base,
    fs: { readTextFile: true, writeTextFile: true },
    terminal: true,
  });
  expect(servedClient({}, "accept-edits", "v1")).toEqual({
    ...base,
    fs: { readTextFile: true, writeTextFile: true },
  });
  for (const preset of ["auto", "read-only"] as const)
    expect(servedClient({}, preset, "v1")).toEqual({ ...base, fs: { readTextFile: true } });
  expect(servedClient({ fs: false }, "read-only", "v1")).toEqual(base);
  // v2 has no client file or terminal methods, and marks terminal sign-in by an object.
  for (const preset of ["full-access", "read-only"] as const)
    expect(servedClient({}, preset, "v2")).toEqual({
      elicitation: { form: {}, url: {} },
      auth: { terminal: {} },
    });
});

test("under the preset a permission is answered at once: allow_once where the table allows, reject_once where not", async () => {
  const { peer } = start("accept-edits");
  expect(await peer.serve(permission("1", "edit"))).toEqual({
    jsonrpc: "2.0",
    id: "1",
    result: { outcome: { outcome: "selected", optionId: "once" } },
  });
  expect(await peer.serve(permission("2", "execute"))).toMatchObject({
    result: { outcome: { outcome: "selected", optionId: "no" } },
  });
  expect(notices()).toEqual([
    "allowed file_change (accept-edits): a edit",
    "declined command (accept-edits): a execute",
  ]);
  const [raised, resolved] = told();
  expect(raised).toMatchObject({
    kind: "request",
    request_kind: "permission",
    approval_kind: "file_change",
    title: "a edit",
    subject: {
      type: "tool_call",
      tool_call: { tool_call_id: "tc1", title: "a edit", kind: "edit" },
    },
    options: [
      { option_id: "once", name: "Allow once", option_kind: "allow_once" },
      { option_id: "always", name: "Always", option_kind: "allow_always" },
      { option_id: "no", name: "Reject", option_kind: "reject_once" },
    ],
  });
  expect(resolved).toMatchObject({ kind: "request_resolved", outcome: "auto" });
});

test("a permission with no reject option and nothing allowed answers the cancelled outcome", async () => {
  const { peer } = start("read-only");
  const frame = call("1", "session/request_permission", {
    toolCall: { toolCallId: "tc", title: "x", kind: "execute" },
    options: [OPTIONS[0]],
  });
  expect(await peer.serve(frame)).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });
});

test("a caller answers a permission within its window, an allow_always included", async () => {
  const { peer, controls } = start("full-access", { answer_ms: 60_000 });
  const serving = peer.serve(permission("1", "execute"));
  const [raised] = told();
  const request_id = raised?.kind === "request" ? raised.request_id : "";
  await controls.post({ kind: "answer", request_id, option_id: "always", by: { actor: "user" } });
  expect(await serving).toMatchObject({
    result: { outcome: { outcome: "selected", optionId: "always" } },
  });
  expect(notices()).toEqual([]);
});

test("a caller's cancel, the turn's end, and the agent's own cancel each answer the permission cancelled", async () => {
  const first = start("full-access", "wait");
  const asking = first.peer.serve(permission("1", "execute"));
  const [raised] = told();
  const request_id = raised?.kind === "request" ? raised.request_id : "";
  await first.controls.post({
    kind: "answer",
    request_id,
    answer: { outcome: "cancelled" },
    by: { actor: "user" },
  });
  expect(await asking).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });

  const ending = first.peer.serve(permission("2", "execute"));
  first.ended.abort();
  expect(await ending).toMatchObject({ result: { outcome: { outcome: "cancelled" } } });

  const second = start("full-access", "wait");
  const withdrawn = second.peer.serve(permission("3", "execute"));
  expect(
    second.peer.serve({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: "3" } }),
  ).toBeUndefined();
  expect(await withdrawn).toMatchObject({ id: "3", error: { code: -32800 } });
  expect(told().at(-1)).toMatchObject({ kind: "request_resolved", outcome: "cancelled" });
});

for (const version of ["v1", "v2"] as const) {
  for (const id of [3, "3"] as const) {
    test(`${version} withdrawing the ${typeof id} id leaves the other permission open`, async () => {
      const { peer, controls, ended } = start("full-access", "wait", {}, version);
      const other = id === 3 ? "3" : 3;
      const withdrawn = peer.serve({ ...permission("3", "execute"), id });
      const pending = peer.serve({ ...permission("3", "read"), id: other });
      try {
        const requests = told().filter((event) => event.kind === "request");
        expect(requests).toHaveLength(2);
        const remaining = requests[1];
        if (!remaining || !withdrawn || !pending) throw new Error("missing permission");
        expect(
          peer.serve({ jsonrpc: "2.0", method: "$/cancel_request", params: { requestId: id } }),
        ).toBeUndefined();
        expect(await Promise.race([withdrawn, pending])).toMatchObject({
          id,
          error: { code: -32800 },
        });
        await controls.post({
          kind: "answer",
          request_id: remaining.request_id,
          option_id: "always",
          by: { actor: "user" },
        });
        expect(await pending).toMatchObject({
          id: other,
          result: { outcome: { outcome: "selected", optionId: "always" } },
        });
      } finally {
        ended.abort();
        await Promise.all([withdrawn, pending]);
      }
    });
  }
}

test("files: a read answers under every preset; a write is not served where it was not declared", async () => {
  const { peer } = start("read-only");
  expect(await peer.serve(call("1", "fs/read_text_file", { path: join(work, "a.txt") }))).toEqual({
    jsonrpc: "2.0",
    id: "1",
    result: { content: "alpha\n" },
  });
  const write = await peer.serve(
    call("2", "fs/write_text_file", { path: join(work, "a.txt"), content: "x" }),
  );
  expect(write).toMatchObject({ error: { code: -32601 } });
  expect(readFileSync(join(work, "a.txt"), "utf8")).toBe("alpha\n");
  const refused = await peer.serve(call("3", "fs/read_text_file", { path: "/etc/hostname" }));
  expect(refused).toMatchObject({ error: { code: -32602 } });
  expect(notices().at(-1)).toContain("refused fs/read_text_file");
});

test("terminals are served only under a preset that allows commands", async () => {
  const denied = start("accept-edits").peer;
  expect(await denied.serve(call("1", "terminal/create", { command: "true" }))).toMatchObject({
    error: { code: -32601 },
  });
  await denied.close();
  const { peer } = start("full-access");
  const made = await peer.serve(call("2", "terminal/create", { command: "echo", args: ["hi"] }));
  const result = made?.["result"];
  const terminalId = isRecord(result) ? String(result["terminalId"]) : "";
  expect(await peer.serve(call("3", "terminal/wait_for_exit", { terminalId }))).toMatchObject({
    result: { exitCode: 0 },
  });
  expect(await peer.serve(call("4", "terminal/output", { terminalId }))).toMatchObject({
    result: { output: "hi\n" },
  });
});

test("an elicitation in form mode is a request the preset declines, and a caller may answer", async () => {
  const schema = { type: "object", properties: { name: { type: "string" } } };
  const { peer } = start("full-access");
  const form = call("1", "elicitation/create", {
    mode: "form",
    message: "Name?",
    requestedSchema: schema,
    toolCallId: "tc",
  });
  expect(await peer.serve(form)).toEqual({
    jsonrpc: "2.0",
    id: "1",
    result: { action: "decline" },
  });
  expect(told()[0]).toMatchObject({
    kind: "request",
    request_kind: "elicitation",
    title: "Name?",
    schema,
    subject: { tool_call_id: "tc" },
  });

  const waiting = start("full-access", "wait");
  const asked = waiting.peer.serve({ ...form, id: "2" });
  const raised = told().at(-1);
  const request_id = raised?.kind === "request" ? raised.request_id : "";
  const bad = await waiting.controls.post({
    kind: "answer",
    request_id,
    answer: { action: "maybe" },
    by: { actor: "user" },
  });
  expect(bad).toMatchObject({ ok: false, code: "invalid_arguments" });
  await waiting.controls.post({
    kind: "answer",
    request_id,
    answer: { action: "accept", content: { name: "Q" } },
    by: { actor: "user" },
  });
  expect(await asked).toMatchObject({ result: { action: "accept", content: { name: "Q" } } });
});

test("an elicitation in URL mode is resolved by the agent's elicitation/complete", async () => {
  const { peer } = start("full-access", "wait");
  const asked = peer.serve(
    call("1", "elicitation/create", {
      mode: "url",
      message: "Sign in",
      url: "https://example.com/x",
      elicitationId: "e1",
    }),
  );
  expect(told()[0]).toMatchObject({
    url: "https://example.com/x",
    subject: { elicitation_id: "e1" },
  });
  expect(
    peer.serve({ jsonrpc: "2.0", method: "elicitation/complete", params: { elicitationId: "e1" } }),
  ).toBeUndefined();
  expect(await asked).toMatchObject({ result: { action: "accept" } });
  expect(told().at(-1)).toMatchObject({ outcome: "answered", by: { actor: "agent" } });
});

test("a method the host does not serve, an extension included, is -32601 with a notice", async () => {
  const { peer } = start("full-access");
  for (const method of ["_vendor/thing", "providers/list"])
    expect(await peer.serve(call("1", method, {}))).toMatchObject({ error: { code: -32601 } });
  expect(notices().at(-1)).toBe("answered providers/list: not served");
  expect(peer.serve({ jsonrpc: "2.0", id: "x", result: {} })).toBeUndefined();
});

test("a v2 permission names its subject: a command is decided as a command, a tool call by its kind", async () => {
  const { peer } = start("accept-edits", undefined, {}, "v2");
  const command = call("1", "session/request_permission", {
    title: "Run make",
    subject: { type: "command", command: "make", cwd: work },
    options: OPTIONS,
  });
  const edit = call("2", "session/request_permission", {
    title: "Edit a.txt",
    subject: { type: "tool_call", toolCall: { toolCallId: "tc2", kind: "edit" } },
    options: OPTIONS,
  });
  expect(await peer.serve(command)).toMatchObject({ result: { outcome: { optionId: "no" } } });
  expect(await peer.serve(edit)).toMatchObject({ result: { outcome: { optionId: "once" } } });
  const raised = told().filter((event) => event.kind === "request");
  expect(raised[0]).toMatchObject({
    approval_kind: "command",
    title: "Run make",
    subject: { type: "command", command: "make" },
  });
  // One subject shape on both versions: v1's bare tool call is named the way v2 names it.
  expect(raised[1]).toEqual(
    expect.objectContaining({
      approval_kind: "file_change",
      title: "Edit a.txt",
      subject: { type: "tool_call", tool_call: { tool_call_id: "tc2", kind: "edit" } },
    }),
  );
});
