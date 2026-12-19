import { expect, test } from "bun:test";
import type { HarnessEvent } from "../src/driver-kit/contract.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { driver } from "../src/drivers/agy-acp.ts";
import {
  acpEngine,
  chunk,
  ioWith,
  methods,
  paramsOf,
  requests,
  SESSION,
  spawned,
  THREAD,
  turn,
  update,
  USAGE,
  legacyLines,
} from "./support/acp-engine.ts";
import { scriptedChild } from "./support/scripted-rpc.ts";
import { SIGN_IN } from "../src/wire/acp/session.ts";

test("a first turn opens a session, streams text, thinking and tools, and ends with usage", async () => {
  const child = scriptedChild(
    acpEngine({
      turn: (out) => {
        out(chunk("agent_thought_chunk", "Thinking it over."));
        out(
          update("tool_call", {
            toolCallId: "call_1",
            name: "run_command",
            status: "in_progress",
            title: "echo hi",
            rawInput: { CommandLine: "echo hi" },
          }),
        );
        out(
          update("tool_call_update", {
            toolCallId: "call_1",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: "hi\n" } }],
          }),
        );
        out(chunk("agent_message_chunk", "po"));
        out(chunk("agent_message_chunk", "ng"));
        return { stopReason: "end_turn", usage: USAGE };
      },
    }),
  );
  const events: HarnessEvent[] = [];
  const sessions: unknown[] = [];
  const outcome = await driver(kit)
    .open(THREAD)
    .run(
      { ...turn("Reply with exactly: pong"), reasoning: "medium" },
      ioWith(child, events, { session: (ref: unknown) => sessions.push(ref) }),
    );

  expect(outcome).toMatchObject({
    status: "success",
    response: "pong",
    harness_status: "end_turn",
    usage: {
      input_tokens: 18696,
      output_tokens: 20,
      thinking_tokens: 18,
      cache_read_tokens: 5,
      cache_write_tokens: 0,
      total_tokens: 18716,
    },
  });
  // The lines the thread's log keeps are today's, whichever vocabulary the wire tells them in.
  expect(legacyLines(events)).toEqual([
    { kind: "thinking", text: "Thinking it over." },
    { kind: "tool", name: "run_command", content: '{"CommandLine":"echo hi"}' },
    { kind: "tool", name: "run_command", content: "hi\n", failed: false },
    { kind: "usage", usage: outcome.usage },
    { kind: "assistant", text: "pong" },
  ]);
  expect(sessions).toEqual([{ id: SESSION }]);
  expect(methods(child)).toEqual([
    "initialize",
    "session/new",
    "session/set_model",
    "session/set_config_option",
    "session/prompt",
  ]);
  expect(paramsOf(child, "session/new")).toEqual({ cwd: "/work", mcpServers: [] });
  expect(paramsOf(child, "session/set_model")).toEqual({
    sessionId: SESSION,
    modelId: "gemini-4-neon-high",
  });
  expect(paramsOf(child, "session/set_config_option")).toEqual({
    sessionId: SESSION,
    configId: "thought_level",
    value: "medium",
  });
  expect(paramsOf(child, "session/prompt")).toEqual({
    sessionId: SESSION,
    prompt: [{ type: "text", text: "Reply with exactly: pong" }],
  });
  expect(spawned.at(-1)?.argv).toEqual([
    "agy",
    "acp",
    "--disable-telemetry",
    "--dangerously-skip-permissions",
  ]);
});

test("a thread with a session resumes it instead of opening a new one", async () => {
  const child = scriptedChild(acpEngine({ turn: () => ({ stopReason: "end_turn" }) }));
  const outcome = await driver(kit)
    .open({ ...THREAD, session: { id: SESSION } })
    .run(turn("again"), ioWith(child, []));

  expect(outcome.status).toBe("success");
  expect(methods(child)).not.toContain("session/new");
  expect(paramsOf(child, "session/resume")).toEqual({
    sessionId: SESSION,
    cwd: "/work",
    mcpServers: [],
  });
});

test.each([
  ["read-only", "plan"],
  ["auto", "auto"],
  ["accept-edits", "accept-edits"],
] as const)("preset %s sets agy's mode %s and skips no permission", async (preset, mode) => {
  const child = scriptedChild(acpEngine({ turn: () => ({ stopReason: "end_turn" }) }));
  await driver(kit)
    .open({ ...THREAD, preset })
    .run(turn("go"), ioWith(child, []));

  expect(paramsOf(child, "session/set_mode")).toEqual({ sessionId: SESSION, modeId: mode });
  expect(spawned.at(-1)?.argv).toEqual(["agy", "acp", "--disable-telemetry"]);
});

test("an interrupt cancels the session and the turn ends interrupted", async () => {
  const abort = new AbortController();
  const child = scriptedChild((frame, out) => {
    if (frame["method"] === "session/cancel") {
      out({ jsonrpc: "2.0", id: "p", result: {} });
      const prompt = requests(child).find((sent) => sent["method"] === "session/prompt");
      out({ jsonrpc: "2.0", id: prompt?.["id"], result: { stopReason: "cancelled" } });
      return;
    }
    acpEngine({
      turn: () => {
        abort.abort();
        return undefined;
      },
    })(frame, out);
  });
  const outcome = await driver(kit)
    .open(THREAD)
    .run(turn("sleep"), ioWith(child, [], { interrupted: abort.signal }));

  expect(outcome.status).toBe("interrupted");
  expect(paramsOf(child, "session/cancel")).toEqual({ sessionId: SESSION });
});

test("a permission request is declined, since a runner has no person to ask", async () => {
  const child = scriptedChild(
    acpEngine({
      turn: (out) => {
        out({
          jsonrpc: "2.0",
          id: 7,
          method: "session/request_permission",
          params: {
            sessionId: SESSION,
            toolCall: { toolCallId: "call_2", title: "rm -rf build" },
            options: [
              { optionId: "allow", name: "Allow", kind: "allow_once" },
              { optionId: "deny", name: "Deny", kind: "reject_once" },
            ],
          },
        });
        return { stopReason: "end_turn" };
      },
    }),
  );
  const events: HarnessEvent[] = [];
  await driver(kit)
    .open({ ...THREAD, preset: "auto" })
    .run(turn("go"), ioWith(child, events));

  expect(child.sent).toContainEqual({
    jsonrpc: "2.0",
    id: 7,
    result: { outcome: { outcome: "selected", optionId: "deny" } },
  });
  // The preset's answer, said as the approval table says every one (driver-kit/approvals.ts).
  expect(events).toContainEqual({
    type: "notice",
    text: "declined permission (auto): rm -rf build",
  });
});

test("a session agy refuses for want of a sign-in ends the turn auth_required, saying what to do", async () => {
  const child = scriptedChild(
    acpEngine({
      fail: { "session/new": { code: -32000, message: "Authentication required" } },
    }),
  );
  const outcome = await driver(kit).open(THREAD).run(turn("go"), ioWith(child, []));

  expect(outcome).toMatchObject({
    status: "error",
    error_kind: "auth_required",
    next_action: SIGN_IN,
  });
  expect(methods(child)).not.toContain("session/prompt");
});

test("a failed tool and a refused turn are reported as such", async () => {
  const child = scriptedChild(
    acpEngine({
      turn: (out) => {
        out(update("tool_call", { toolCallId: "c", name: "run_command", status: "in_progress" }));
        out(update("tool_call_update", { toolCallId: "c", status: "failed", content: [] }));
        return { stopReason: "refusal" };
      },
    }),
  );
  const events: HarnessEvent[] = [];
  const outcome = await driver(kit).open(THREAD).run(turn("go"), ioWith(child, events));

  expect(legacyLines(events)).toContainEqual({
    kind: "tool",
    name: "run_command",
    content: "",
    failed: true,
  });
  expect(outcome).toMatchObject({ status: "error", harness_status: "refusal" });
});

test("a prompt agy answers with an error ends the turn in error with that text", async () => {
  const child = scriptedChild(acpEngine({ fail: { "session/prompt": "quota exhausted" } }));
  const outcome = await driver(kit).open(THREAD).run(turn("go"), ioWith(child, []));

  expect(outcome).toMatchObject({ status: "error", error: "quota exhausted" });
});

test("a new session without an id ends the turn in error and stores no session", async () => {
  const engine = acpEngine({ turn: () => ({ stopReason: "end_turn" }) });
  const child = scriptedChild((frame, out) => {
    if (frame["method"] === "session/new") out({ jsonrpc: "2.0", id: frame["id"], result: {} });
    else engine(frame, out);
  });
  const sessions: unknown[] = [];
  const outcome = await driver(kit)
    .open(THREAD)
    .run(turn("go"), ioWith(child, [], { session: (ref: unknown) => sessions.push(ref) }));

  expect(outcome).toMatchObject({
    status: "error",
    error: expect.stringContaining("session/new answered no sessionId"),
  });
  expect(sessions).toEqual([]);
});

test("under accept-edits a file change agy asks about is allowed once, a command still declined", async () => {
  const asking = (id: number, kind: string, title: string) => ({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId: SESSION,
      toolCall: { toolCallId: `call_${id}`, title, kind },
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    },
  });
  const child = scriptedChild(
    acpEngine({
      turn: (out) => {
        out(asking(8, "edit", "edit a.txt"));
        out(asking(9, "execute", "rm -rf build"));
        return { stopReason: "end_turn" };
      },
    }),
  );
  await driver(kit)
    .open({ ...THREAD, preset: "accept-edits" })
    .run(turn("go"), ioWith(child, []));

  expect(child.sent).toContainEqual({
    jsonrpc: "2.0",
    id: 8,
    result: { outcome: { outcome: "selected", optionId: "allow" } },
  });
  expect(child.sent).toContainEqual({
    jsonrpc: "2.0",
    id: 9,
    result: { outcome: { outcome: "selected", optionId: "deny" } },
  });
});

test("agy acp starts with telemetry and auto-update off, its log in the thread's own folder (code-yeongyu/fap-drivers#11)", async () => {
  const child = scriptedChild(acpEngine({ turn: () => ({ stopReason: "end_turn" }) }));
  await driver(kit)
    .open({ ...THREAD, preset: "read-only", thread_dir: "/state/threads/th1" })
    .run(turn("go"), ioWith(child, []));

  expect(spawned.at(-1)?.argv).toEqual([
    "agy",
    "acp",
    "--disable-telemetry",
    "--log-file",
    "/state/threads/th1/agy-acp.log",
  ]);
  expect(spawned.at(-1)?.env["AGY_CLI_DISABLE_AUTO_UPDATE"]).toBe("1");
});
