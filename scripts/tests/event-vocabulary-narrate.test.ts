import { expect, test } from "bun:test";
import type { EventLog } from "../src/core/events/events.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { narrate } from "../src/core/events/narrate.ts";
import type { HarnessEvent } from "../src/driver-kit/contract.ts";
import { USAGE } from "./support/vocabulary.ts";

// The entity vocabulary (event vocabulary 2) as the one writer of the log writes it: every driver's
// events also become the new family, marked `v: 2`, beside the lines they always wrote, and a
// driver that tells the new family gets today's lines derived from it.

type Line = Readonly<Record<string, unknown>>;

const recording = (): { readonly log: EventLog; readonly lines: Line[] } => {
  const lines: Line[] = [];
  const log: EventLog = {
    append: (turn_id, body) => {
      lines.push({ turn_id, ...body });
    },
    end: () => false,
  };
  return { log, lines };
};

const narrated = (events: readonly HarnessEvent[]) => {
  const { log, lines } = recording();
  const narrator = narrate(log, TurnId("t0001"));
  for (const event of events) narrator.emit(event);
  narrator.flush();
  return { lines, failures: narrator.failures() };
};

const legacy = (lines: readonly Line[]) => lines.filter((line) => line["v"] === undefined);
const family = (lines: readonly Line[]) => lines.filter((line) => line["v"] === 2);

const LEGACY_EVENTS: readonly HarnessEvent[] = [
  { type: "thinking", text: "plan" },
  { type: "thinking", text: " more" },
  { type: "text", text: "Hel" },
  { type: "text", text: "lo" },
  { type: "tool_start", id: "call-1", name: "Bash", input: { command: "false" } },
  { type: "tool_end", id: "call-1", output: "boom", failed: true, exit_code: 1 },
  { type: "text", text: "done" },
  { type: "usage", usage: USAGE, cost_usd: 0.25 },
  { type: "notice", text: "rate limited" },
];

test("a driver's legacy events still write today's lines, in today's order and shape", () => {
  expect(legacy(narrated(LEGACY_EVENTS).lines)).toEqual([
    { turn_id: "t0001", kind: "thinking", text: "plan" },
    { turn_id: "t0001", kind: "thinking", text: " more" },
    { turn_id: "t0001", kind: "assistant", text: "Hello" },
    { turn_id: "t0001", kind: "tool", name: "Bash", content: '{"command":"false"}' },
    { turn_id: "t0001", kind: "tool", name: "Bash", content: "boom", failed: true },
    { turn_id: "t0001", kind: "usage", usage: USAGE, cost_usd: 0.25 },
    { turn_id: "t0001", kind: "notice", text: "rate limited" },
    { turn_id: "t0001", kind: "assistant", text: "done" },
  ]);
});

test("the same legacy events also write the entity vocabulary, one entity per message and call", () => {
  expect(family(narrated(LEGACY_EVENTS).lines)).toEqual([
    {
      turn_id: "t0001",
      v: 2,
      kind: "message_chunk",
      message_id: "t0001-1",
      role: "thought",
      content: { type: "text", text: "plan" },
    },
    {
      turn_id: "t0001",
      v: 2,
      kind: "message_chunk",
      message_id: "t0001-1",
      role: "thought",
      content: { type: "text", text: " more" },
    },
    {
      turn_id: "t0001",
      v: 2,
      kind: "message_chunk",
      message_id: "t0001-2",
      role: "assistant",
      content: { type: "text", text: "Hello" },
    },
    {
      turn_id: "t0001",
      v: 2,
      kind: "tool_call",
      tool_call_id: "call-1",
      name: "Bash",
      title: "Bash",
      status: "in_progress",
      raw_input: { command: "false" },
    },
    {
      turn_id: "t0001",
      v: 2,
      kind: "tool_call",
      tool_call_id: "call-1",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: "boom" } }],
    },
    { turn_id: "t0001", v: 2, kind: "usage", ...USAGE, cost: { amount: 0.25, currency: "USD" } },
    { turn_id: "t0001", v: 2, kind: "notice", severity: "info", title: "rate limited" },
    {
      turn_id: "t0001",
      v: 2,
      kind: "message_chunk",
      message_id: "t0001-3",
      role: "assistant",
      content: { type: "text", text: "done" },
    },
  ]);
});

test("a driver that speaks the vocabulary gets today's lines and its failure tally from it", () => {
  const vocabulary = (event: Extract<HarnessEvent, { type: "vocabulary" }>["event"]) =>
    ({ type: "vocabulary", event }) satisfies HarnessEvent;
  const { lines, failures } = narrated([
    vocabulary({
      kind: "message_chunk",
      message_id: "m1",
      role: "thought",
      content: { type: "text", text: "hm" },
    }),
    vocabulary({
      kind: "message_chunk",
      message_id: "m2",
      role: "assistant",
      content: { type: "text", text: "Hel" },
    }),
    vocabulary({
      kind: "message_chunk",
      message_id: "m2",
      role: "assistant",
      content: { type: "text", text: "lo" },
    }),
    vocabulary({
      kind: "tool_call",
      tool_call_id: "c1",
      title: "Read a.ts",
      tool_kind: "read",
      status: "pending",
      raw_input: { path: "a.ts" },
    }),
    vocabulary({ kind: "tool_call", tool_call_id: "c1", status: "in_progress" }),
    vocabulary({
      kind: "tool_call",
      tool_call_id: "c1",
      status: "failed",
      content: [{ type: "content", content: { type: "text", text: "missing" } }],
    }),
    vocabulary({ kind: "tool_call", tool_call_id: "c1", status: "failed" }),
    vocabulary({
      kind: "plan",
      plan_id: "plan",
      entries: [{ content: "read", status: "completed" }],
    }),
    vocabulary({
      kind: "message",
      message_id: "m3",
      role: "assistant",
      content: [{ type: "text", text: "after" }],
    }),
    vocabulary({
      kind: "message_chunk",
      message_id: "m4",
      role: "user",
      content: { type: "text", text: "hi" },
    }),
    vocabulary({
      kind: "usage",
      input_tokens: 1,
      output_tokens: 2,
      thinking_tokens: 0,
      cache_read_tokens: 0,
      total_tokens: 3,
    }),
    vocabulary({
      kind: "notice",
      severity: "warning",
      title: "slow",
      description: "the backend is slow",
    }),
  ]);
  expect(legacy(lines)).toEqual([
    { turn_id: "t0001", kind: "thinking", text: "hm" },
    { turn_id: "t0001", kind: "assistant", text: "Hello" },
    { turn_id: "t0001", kind: "tool", name: "Read a.ts", content: '{"path":"a.ts"}' },
    { turn_id: "t0001", kind: "tool", name: "Read a.ts", content: "missing", failed: true },
    {
      turn_id: "t0001",
      kind: "usage",
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        total_tokens: 3,
      },
    },
    { turn_id: "t0001", kind: "notice", text: "slow: the backend is slow" },
    { turn_id: "t0001", kind: "assistant", text: "after" },
  ]);
  expect(family(lines).map((line) => line["kind"])).toEqual([
    "message_chunk",
    "message_chunk",
    "message_chunk",
    "tool_call",
    "tool_call",
    "tool_call",
    "tool_call",
    "plan",
    "message",
    "message_chunk",
    "usage",
    "notice",
  ]);
  expect(failures).toEqual({ count: 1, since_last_edit: 1 });
});

test("a told tool call cut short is no failure, and a raw output that is not text is serialised", () => {
  const told = (event: Extract<HarnessEvent, { type: "vocabulary" }>["event"]): HarnessEvent => ({
    type: "vocabulary",
    event,
  });
  const { lines, failures } = narrated([
    told({ kind: "tool_call", tool_call_id: "a", title: "Bash", status: "in_progress" }),
    told({ kind: "tool_call", tool_call_id: "a", status: "cancelled" }),
    told({ kind: "tool_call", tool_call_id: "b", title: "Read", status: "in_progress" }),
    told({ kind: "tool_call", tool_call_id: "b", status: "completed", raw_output: { lines: 2 } }),
  ]);
  expect(failures).toEqual({ count: 0, since_last_edit: 0 });
  expect(legacy(lines).filter((line) => line["kind"] === "tool")).toEqual([
    { turn_id: "t0001", kind: "tool", name: "Bash", content: "" },
    { turn_id: "t0001", kind: "tool", name: "Bash", content: "", failed: false },
    { turn_id: "t0001", kind: "tool", name: "Read", content: "" },
    { turn_id: "t0001", kind: "tool", name: "Read", content: '{"lines":2}', failed: false },
  ]);
});
