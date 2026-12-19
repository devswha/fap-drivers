import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stableIdentity } from "../src/wire/acp/probe.ts";
import { expect, test } from "bun:test";
import { isRecord } from "../src/core/disk/files.ts";
import { FOLDED, foldUpdate, newFold, PLAN_ID } from "../src/wire/acp/updates.ts";
import { UPDATE_KINDS as KINDS } from "../src/conformance/acp-updates.ts";
import { definitions, instanceOf, loadSchema, variants } from "../src/conformance/acp-schema.ts";

// A06-UPDATES on v1: every `session/update` variant of the pinned schema becomes the event kind
// plan Appendix A and B give it, with its `_meta` and its entity id kept, and one the host does
// not know is kept whole as `other`. A refreshed schema with a variant this table lacks fails here.

const v1 = definitions(await loadSchema("schema/v1/schema.unstable.json"));
const updates = variants(v1, "SessionUpdate", "sessionUpdate");

test("every v1 session/update variant of the pinned schema has its kind here, and no other", () => {
  expect([...updates.keys()].toSorted()).toEqual(Object.keys(KINDS).toSorted());
  expect(FOLDED.toSorted()).toEqual(
    Object.entries(KINDS)
      .filter(([, kind]) => kind !== "other")
      .map(([variant]) => variant)
      .toSorted(),
  );
});

for (const [variant, schema] of updates)
  test(`${variant} folds to ${KINDS[variant]} with its _meta`, () => {
    const update = instanceOf(v1, schema, variant);
    if (!isRecord(update)) throw new Error(`no instance of ${variant}`);
    const event = foldUpdate(update, newFold("t0001"));
    expect<string>(event.kind).toBe(KINDS[variant] ?? "missing");
    if (event.kind === "other") expect(event.update).toEqual(update);
    else expect(Object.entries(event)).toContainEqual(["_meta", { "example.com/key": variant }]);
  });

test("an entity keeps the agent's own id, and a v1 plan is the thread's one plan", () => {
  const fold = newFold("t0001");
  expect(
    foldUpdate(
      { sessionUpdate: "tool_call", toolCallId: "c1", kind: "edit", rawInput: { aB: 1 } },
      fold,
    ),
  ).toEqual({ kind: "tool_call", tool_call_id: "c1", tool_kind: "edit", raw_input: { aB: 1 } });
  expect(
    foldUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "c1",
        status: "completed",
        content: [{ type: "diff", path: "/w/a.ts", oldText: "a", newText: "b" }],
      },
      fold,
    ),
  ).toEqual({
    kind: "tool_call",
    tool_call_id: "c1",
    status: "completed",
    content: [{ type: "diff", path: "/w/a.ts", old_text: "a", new_text: "b" }],
  });
  expect(
    foldUpdate({ sessionUpdate: "plan", entries: [{ content: "x", status: "pending" }] }, fold),
  ).toEqual({ kind: "plan", plan_id: PLAN_ID, entries: [{ content: "x", status: "pending" }] });
});

test("message chunks without an id join one message per role until something else comes", () => {
  const fold = newFold("t0001");
  const say = (sessionUpdate: string, text: string) =>
    foldUpdate({ sessionUpdate, content: { type: "text", text } }, fold);
  const ids = [
    say("agent_thought_chunk", "a"),
    say("agent_thought_chunk", "b"),
    say("agent_message_chunk", "c"),
    say("agent_message_chunk", "d"),
    foldUpdate({ sessionUpdate: "tool_call", toolCallId: "t" }, fold),
    say("agent_message_chunk", "e"),
  ].map((event) =>
    event.kind === "message_chunk" ? `${event.role}:${event.message_id}` : event.kind,
  );
  expect(ids).toEqual([
    "thought:t0001-1",
    "thought:t0001-1",
    "assistant:t0001-2",
    "assistant:t0001-2",
    "tool_call",
    "assistant:t0001-3",
  ]);
});

test("a variant the host does not know is kept whole", () => {
  const update = { sessionUpdate: "_vendor_thing", anyField: { nested: [1] } };
  expect(foldUpdate(update, newFold("t0001"))).toEqual({ kind: "other", update });
});

test("a config event carries the whole current set, a mode change included", () => {
  const fold = newFold("t0001", [{ id: "plan", name: "Plan" }], { current: [] });
  foldUpdate(
    {
      sessionUpdate: "config_option_update",
      configOptions: [{ id: "effort", currentValue: "low" }],
    },
    fold,
  );
  const changed = foldUpdate({ sessionUpdate: "current_mode_update", currentModeId: "plan" }, fold);
  expect(changed.kind === "config" ? changed.options.map((option) => option["id"]) : []).toEqual([
    "effort",
    "mode",
  ]);
});

test("a tool call status outside the closed set is kept, marked as the agent's own", () => {
  const event = foldUpdate(
    { sessionUpdate: "tool_call", toolCallId: "c1", title: "Fetch", status: "queued" },
    newFold("t0001"),
  );
  expect(event).toMatchObject({ kind: "tool_call", status: "_queued", agent_status: "queued" });
  const own = foldUpdate(
    { sessionUpdate: "tool_call", toolCallId: "c2", title: "Fetch", status: "_queued" },
    newFold("t0001"),
  );
  // Both spellings fold to one status, and each keeps the agent's own beside it.
  expect(own).toMatchObject({ kind: "tool_call", status: "_queued", agent_status: "_queued" });
  const known = foldUpdate(
    { sessionUpdate: "tool_call", toolCallId: "c3", title: "Fetch", status: "completed" },
    newFold("t0001"),
  );
  expect(Object.hasOwn(known, "agent_status")).toBe(false);
});

test("a package runner's probe answer is kept a day, a fixed binary's for its identity", () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-probe-"));
  try {
    const runner = join(dir, "npx");
    const agent = join(dir, "agent");
    writeFileSync(runner, "");
    writeFileSync(agent, "");
    expect({ runner: stableIdentity(runner), agent: typeof stableIdentity(agent) }).toEqual({
      runner: undefined,
      agent: "string",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
