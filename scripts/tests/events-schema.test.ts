import { expect, test } from "bun:test";
import type { EventLog } from "../src/core/events/events.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { narrate } from "../src/core/events/narrate.ts";
import { streamSchema } from "../src/core/events/stream-schema.ts";
import { VOCABULARY_KINDS, type VocabularyBody } from "../src/core/events/vocabulary.ts";
import type { HarnessEvent } from "../src/driver-kit/contract.ts";
import { problems } from "../vendor/surface/index.ts";
import { USAGE } from "./support/vocabulary.ts";

// The schema FAP publishes as schema/events.json holds what the host really writes: every line
// of the entity vocabulary the one writer produces fits it, with the turn's lifecycle and idle.

type Line = Readonly<Record<string, unknown>>;

const told = (events: readonly VocabularyBody[]): HarnessEvent[] =>
  events.map((event) => ({ type: "vocabulary", event }));

const EVENTS: readonly HarnessEvent[] = [
  { type: "thinking", text: "plan" },
  { type: "text", text: "Hello" },
  { type: "tool_start", id: "call-1", name: "Bash", input: { command: "false" } },
  { type: "tool_end", id: "call-1", output: "boom", failed: true, exit_code: 1 },
  { type: "usage", usage: USAGE, cost_usd: 0.25 },
  { type: "notice", text: "rate limited" },
  {
    type: "vocabulary",
    event: {
      kind: "request",
      request_id: "r1",
      request_kind: "permission",
      approval_kind: "command",
      title: "Run bun test",
      options: [{ option_id: "allow", name: "Allow once", option_kind: "allow_once" }],
      blocking: true,
      _meta: { agent: { note: "kept" } },
    },
  },
  { type: "vocabulary", event: { kind: "request_resolved", request_id: "r1", outcome: "auto" } },
  // A status the agent added is kept _-prefixed (wire/acp/updates.ts), and the schema takes it.
  {
    type: "vocabulary",
    event: { kind: "tool_call", tool_call_id: "call-2", title: "Fetch", status: "_queued" },
  },
  {
    type: "vocabulary",
    event: {
      kind: "terminal",
      terminal_id: "t1",
      exit_status: { exit_code: null, signal: "SIGTERM" },
    },
  },
  {
    type: "vocabulary",
    event: { kind: "info", title: "Fix the parser", updated_at: "2026-01-01T00:00:00Z" },
  },
  { type: "vocabulary", event: { kind: "other", update: { sessionUpdate: "cursor_update" } } },
  ...told([
    { kind: "message", message_id: "m1", role: "user", content: [{ type: "text", text: "hi" }] },
    { kind: "peer_message", message_id: "m2", sender: "parent", content: [] },
    { kind: "peer_message_chunk", message_id: "m2", content: { type: "text", text: "go" } },
    { kind: "tool_call_chunk", tool_call_id: "call-1", content: { type: "content" } },
    { kind: "terminal_chunk", terminal_id: "t1", data: "MQo=" },
    { kind: "plan", plan_id: "p1", entries: [{ content: "read", status: "pending" }] },
    { kind: "plan_removed", plan_id: "p1" },
    { kind: "state", state: "idle", stop_reason: "end_turn" },
    { kind: "config", options: [{ id: "mode", current_value: "plan" }] },
    { kind: "commands", commands: [{ name: "init" }] },
    { kind: "compaction", compaction_id: "c1", status: "completed", tokens_before: 9 },
    { kind: "compaction_chunk", compaction_id: "c1", content: { type: "text", text: "sum" } },
    { kind: "subagent", thread: "child", title: "review" },
    { kind: "subagent", thread: "child", state: "running", orphaned: true },
    { kind: "replay_complete" },
    {
      kind: "usage",
      input_tokens: 1,
      cost: { amount: 0.01, currency: "USD", _meta: { source: "agent" } },
    },
    { kind: "plan", plan_id: "p2", markdown: "- read", plan_meta: { source: "agent" } },
  ]),
];

const stored = (): Line[] => {
  const lines: Line[] = [];
  const log: EventLog = {
    append: (turn_id, body) => {
      lines.push({ seq: lines.length + 1, turn_id, at: "2026-01-01T10:00:00.000Z", ...body });
    },
    end: () => false,
  };
  const narrator = narrate(log, TurnId("t0001"));
  for (const event of EVENTS) narrator.emit(event);
  narrator.flush();
  return lines.filter((line) => line["v"] === 2);
};

const LIFECYCLE: readonly Line[] = [
  {
    seq: 1,
    turn_id: "t0001",
    at: "2026-01-01T10:00:00.000Z",
    kind: "turn_started",
    model: "default",
  },
  { seq: 2, turn_id: "t0001", at: "2026-01-01T10:00:00.000Z", kind: "steered", steer_id: "s1" },
  {
    seq: 3,
    turn_id: "t0001",
    at: "2026-01-01T10:00:00.000Z",
    kind: "turn_ended",
    status: "lost",
    response: "",
  },
  { kind: "idle" },
];

test("every entity line the host writes, its lifecycle lines and idle fit the published schema", () => {
  const lines = [...stored(), ...LIFECYCLE];
  expect(lines.map((line) => line["kind"])).toEqual(
    expect.arrayContaining([...VOCABULARY_KINDS, "turn_started", "steered", "turn_ended", "idle"]),
  );
  expect(lines.flatMap((line) => problems(streamSchema(), line))).toEqual([]);
});

test("a line the host never writes does not fit: an unknown field, a missing envelope, a stray v", () => {
  const [first] = stored();
  const misfits: readonly Line[] = [
    { ...first, invented: true },
    { ...first, v: 3 },
    { kind: "notice", v: 2, severity: "info", title: "no envelope" },
    {
      seq: 1,
      turn_id: "t0001",
      at: "2026-01-01T10:00:00.000Z",
      v: 2,
      kind: "turn_started",
      model: "default",
    },
  ];
  for (const line of misfits) expect(problems(streamSchema(), line)).not.toEqual([]);
});

test("a tool call's status is a known one or _-prefixed, and the published schema says so", () => {
  const rendered = JSON.stringify(streamSchema());
  expect(rendered).toContain(
    JSON.stringify({
      anyOf: [
        { enum: ["pending", "in_progress", "paused", "completed", "failed", "cancelled"] },
        { type: "string", pattern: "^_" },
      ],
      description: "One of the known statuses, or one the agent added, _-prefixed.",
    }),
  );
});
