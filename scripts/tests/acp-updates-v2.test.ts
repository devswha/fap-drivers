import { expect, test } from "bun:test";
import { isRecord } from "../src/core/disk/files.ts";
import { newFold } from "../src/wire/acp/updates.ts";
import { FOLDED_V2, foldUpdateV2 } from "../src/wire/acp/updates-v2.ts";
import { UPDATE_KINDS_V2 as KINDS } from "../src/conformance/acp-updates.ts";
import { definitions, instanceOf, loadSchema, variants } from "../src/conformance/acp-schema.ts";

// A06-UPDATES on v2: every `session/update` variant of the pinned v2 schema becomes the event kind
// plan Appendix A and B give it, with its `_meta` and its entity id kept, and one the host does
// not know is kept whole as `other`. A refreshed schema with a variant this table lacks fails here.

const v2 = definitions(await loadSchema("schema/v2/schema.unstable.json"));
const updates = variants(v2, "SessionUpdate", "sessionUpdate");

test("every v2 session/update variant of the pinned schema has its kind here, and no other", () => {
  expect([...updates.keys()].toSorted()).toEqual(Object.keys(KINDS).toSorted());
  expect(FOLDED_V2.toSorted()).toEqual(
    Object.entries(KINDS)
      .filter(([, kind]) => kind !== "other")
      .map(([variant]) => variant)
      .toSorted(),
  );
});

for (const [variant, schema] of updates)
  test(`v2 ${variant} folds to ${KINDS[variant]} with its _meta`, () => {
    const update = instanceOf(v2, schema, variant);
    if (!isRecord(update)) throw new Error(`no instance of ${variant}`);
    const event = foldUpdateV2(update, newFold("t0001"));
    expect<string>(event.kind).toBe(KINDS[variant] ?? "missing");
    if (event.kind === "other") expect(event.update).toEqual(update);
    else expect(Object.entries(event)).toContainEqual(["_meta", { "example.com/key": variant }]);
  });

test("a v2 message is an upsert of the agent's own message, its blocks in FAP's names", () => {
  const fold = newFold("t0001");
  const content = [{ type: "image", data: "AA==", mimeType: "image/png" }];

  expect(foldUpdateV2({ sessionUpdate: "user_message", messageId: "m1", content }, fold)).toEqual({
    kind: "message",
    message_id: "m1",
    role: "user",
    content: [{ type: "image", data: "AA==", mime_type: "image/png" }],
  });
  expect(foldUpdateV2({ sessionUpdate: "agent_thought", messageId: "m2" }, fold)).toEqual({
    kind: "message",
    message_id: "m2",
    role: "thought",
  });
});

test("the idle state ends the turn with its stop reason; terminals and tool content keep their ids", () => {
  const fold = newFold("t0001");

  expect(
    foldUpdateV2(
      { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: [] },
      fold,
    ),
  ).toEqual({ kind: "state", state: "idle", stop_reason: "end_turn", background: [] });
  expect(foldUpdateV2({ sessionUpdate: "state_update", state: "running" }, fold)).toEqual({
    kind: "state",
    state: "running",
  });
  expect(
    foldUpdateV2(
      {
        sessionUpdate: "terminal_update",
        terminalId: "x1",
        command: "ls",
        exitStatus: { exitCode: 0, signal: null },
      },
      fold,
    ),
  ).toEqual({
    kind: "terminal",
    terminal_id: "x1",
    command: "ls",
    exit_status: { exit_code: 0, signal: null },
  });
  expect(
    foldUpdateV2({ sessionUpdate: "terminal_output_chunk", terminalId: "x1", data: "a\n" }, fold),
  ).toEqual({ kind: "terminal_chunk", terminal_id: "x1", data: "a\n" });
  expect(
    foldUpdateV2(
      {
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: "c1",
        content: { type: "content", content: { type: "text", text: "x" } },
      },
      fold,
    ),
  ).toEqual({
    kind: "tool_call_chunk",
    tool_call_id: "c1",
    content: { type: "content", content: { type: "text", text: "x" } },
  });
  expect(foldUpdateV2({ sessionUpdate: "replay_complete" }, fold)).toEqual({
    kind: "replay_complete",
  });
});

test("a v2 variant the host does not know is kept whole", () => {
  const update = { sessionUpdate: "_vendor_thing", anyField: { nested: [1] } };
  expect(foldUpdateV2(update, newFold("t0001"))).toEqual({ kind: "other", update });
});
