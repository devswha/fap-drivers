import { expect, test } from "bun:test";
import { isRecord } from "../src/core/disk/files.ts";
import type { VocabularyBody } from "../src/core/events/vocabulary.ts";
import { newUnfolding, unfoldEvent } from "../src/wire/acp/unfold.ts";
import { FOLDED, foldUpdate, newFold, PLAN_ID } from "../src/wire/acp/updates.ts";
import { definitions, instanceOf, loadSchema, variants } from "../src/conformance/acp-schema.ts";

// The face's half of R02-UPDATES: an event the wire folded from an agent's `session/update` goes
// back out as that same update, for every v1 variant of the pinned schema that has a kind of its
// own, `_meta` included. A variant kept as `other` goes back out whole.

const TURN = "t0001";
const v1 = definitions(await loadSchema("schema/v1/schema.unstable.json"));

for (const [variant, schema] of variants(v1, "SessionUpdate", "sessionUpdate"))
  test(`v1 ${variant} goes back out as the update it was folded from`, () => {
    const update = instanceOf(v1, schema, variant);
    if (!isRecord(update)) throw new Error(`no instance of ${variant}`);
    const unfolding = newUnfolding("v1");
    // A tool call the editor has already seen is updated, never announced again.
    if (variant === "tool_call_update") unfolding.tools.add(String(update["toolCallId"]));
    expect(unfoldEvent(foldUpdate(update, newFold(TURN)), TURN, unfolding)).toEqual([update]);
    if (!FOLDED.includes(variant)) expect(variant).toMatch(/suggestions|cursor/);
  });

test("on v1 an id the host minted is left out, and an agent's own id is kept", () => {
  const unfolding = newUnfolding("v1");
  const chunk = (message_id: string): VocabularyBody => ({
    kind: "message_chunk",
    message_id,
    role: "assistant",
    content: { type: "text", text: "hi" },
  });
  expect(unfoldEvent(chunk(`${TURN}-2`), TURN, unfolding)).toEqual([
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
  ]);
  expect(unfoldEvent(chunk("m-own"), TURN, unfolding)).toEqual([
    {
      sessionUpdate: "agent_message_chunk",
      messageId: "m-own",
      content: { type: "text", text: "hi" },
    },
  ]);
});

test("on v1 a tool call is announced once, then updated", () => {
  const unfolding = newUnfolding("v1");
  const call: VocabularyBody = {
    kind: "tool_call",
    tool_call_id: "c1",
    title: "Read",
    tool_kind: "read",
    raw_input: { filePath: "/w/a" },
  };
  const ended: VocabularyBody = { kind: "tool_call", tool_call_id: "c1", status: "completed" };
  expect(unfoldEvent(call, TURN, unfolding)).toEqual([
    {
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      title: "Read",
      kind: "read",
      rawInput: { filePath: "/w/a" },
    },
  ]);
  expect(unfoldEvent(ended, TURN, unfolding)).toEqual([
    { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" },
  ]);
});

test("v1 has no update for what only v2 carries; v2 sends each", () => {
  const only2: VocabularyBody[] = [
    { kind: "state", state: "idle", stop_reason: "end_turn" },
    { kind: "terminal", terminal_id: "x", command: "ls", exit_status: { exit_code: 0 } },
    { kind: "terminal_chunk", terminal_id: "x", data: "aGk=" },
    {
      kind: "tool_call_chunk",
      tool_call_id: "c",
      content: { type: "content", content: { type: "text", text: "a" } },
    },
    { kind: "replay_complete" },
    { kind: "request", request_id: "r", request_kind: "permission", title: "t", blocking: true },
    { kind: "request_resolved", request_id: "r", outcome: "auto" },
  ];
  for (const event of only2) expect(unfoldEvent(event, TURN, newUnfolding("v1"))).toEqual([]);
  const v2 = newUnfolding("v2");
  expect(only2.slice(0, 5).map((event) => unfoldEvent(event, TURN, v2))).toEqual([
    [{ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }],
    [
      {
        sessionUpdate: "terminal_update",
        terminalId: "x",
        command: "ls",
        exitStatus: { exitCode: 0 },
      },
    ],
    [{ sessionUpdate: "terminal_output_chunk", terminalId: "x", data: "aGk=" }],
    [
      {
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: "c",
        content: { type: "content", content: { type: "text", text: "a" } },
      },
    ],
    [{ sessionUpdate: "replay_complete" }],
  ]);
});

test("v2 names every message, sends whole messages, and updates tool calls only", () => {
  const v2 = newUnfolding("v2");
  expect(
    unfoldEvent(
      {
        kind: "message",
        message_id: `${TURN}-1`,
        role: "thought",
        content: [{ type: "text", text: "a" }],
      },
      TURN,
      v2,
    ),
  ).toEqual([
    {
      sessionUpdate: "agent_thought",
      messageId: `${TURN}-1`,
      content: [{ type: "text", text: "a" }],
    },
  ]);
  expect(unfoldEvent({ kind: "tool_call", tool_call_id: "c", title: "T" }, TURN, v2)).toEqual([
    { sessionUpdate: "tool_call_update", toolCallId: "c", title: "T" },
  ]);
  expect(unfoldEvent({ kind: "plan", plan_id: PLAN_ID, entries: [] }, TURN, v2)).toEqual([
    { sessionUpdate: "plan_update", plan: { planId: PLAN_ID, entries: [] } },
  ]);
});

test("a whole message on v1 goes out as one chunk per block", () => {
  expect(
    unfoldEvent(
      {
        kind: "message",
        message_id: "m",
        role: "user",
        content: [
          { type: "text", text: "a" },
          { type: "image", data: "AA==", mime_type: "image/png" },
        ],
      },
      TURN,
      newUnfolding("v1"),
    ),
  ).toEqual([
    { sessionUpdate: "user_message_chunk", messageId: "m", content: { type: "text", text: "a" } },
    {
      sessionUpdate: "user_message_chunk",
      messageId: "m",
      content: { type: "image", data: "AA==", mimeType: "image/png" },
    },
  ]);
});

test("token usage with no context window has no update; an unknown kind of a newer host none", () => {
  const v1u = newUnfolding("v1");
  expect(unfoldEvent({ kind: "usage", input_tokens: 1, output_tokens: 2 }, TURN, v1u)).toEqual([]);
  expect(unfoldEvent({ kind: "other", event: { kind: "future" } }, TURN, v1u)).toEqual([]);
});

test("an agent's own tool call status goes back out as the agent sent it, bare or _-prefixed", () => {
  for (const version of ["v1", "v2"] as const)
    for (const status of ["queued", "_queued"]) {
      const update = { sessionUpdate: "tool_call_update", toolCallId: "c", status };
      const unfolding = newUnfolding(version);
      unfolding.tools.add("c");
      expect(unfoldEvent(foldUpdate(update, newFold(TURN)), TURN, unfolding)).toEqual([update]);
    }
});
