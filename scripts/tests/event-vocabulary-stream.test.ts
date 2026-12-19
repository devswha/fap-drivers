import { afterEach, beforeEach, expect, test } from "bun:test";
import { cp } from "node:fs/promises";
import { basename } from "node:path";
import { eventsFile, openEventLog } from "../src/core/events/events.ts";
import { parseJsonLine } from "../src/core/disk/files.ts";
import { ThreadId, TurnId } from "../src/core/primitives/ids.ts";
import { eventLine, shown } from "../src/core/events/progress.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { parseEntry, parseEvent } from "../src/core/events/transcript.ts";
import { nextPoll } from "../src/device/subscription.ts";
import { callerFrame } from "../src/link/frames.ts";
import { redials } from "../src/link/redial.ts";
import { ok, quietAll } from "./support/client.ts";
import { CHOOSING, makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { USAGE } from "./support/vocabulary.ts";

// The entity vocabulary (event vocabulary 2) in the log and the stream: a line of the new family is
// kept whole, marked `v: 2`, and a subscriber that asks for `vocabulary: 2` gets the turn's
// lifecycle and the new family instead of today's stream, on every route.

type Line = Readonly<Record<string, unknown>>;

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "ssh");
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.there);
  rig.dispose();
});

test("the log keeps a line of the new family whole, marked v: 2, and today's lines unmarked", async () => {
  const dir = await rig.thread({ mode: "print" });
  const log = openEventLog(dir);
  log.append(TurnId("t0001"), { kind: "assistant", text: "hi" });
  log.append(TurnId("t0001"), {
    v: 2,
    kind: "message_chunk",
    message_id: "m1",
    role: "assistant",
    content: { type: "text", text: "hi" },
    _meta: { "vendor.example/x": 1 },
  });
  const lines = (await Bun.file(eventsFile(dir)).text())
    .trim()
    .split("\n")
    .map((line) => parseJsonLine(line) ?? {});
  expect(lines.map(({ at: _at, ...line }) => line)).toEqual([
    { seq: 1, turn_id: "t0001", kind: "assistant", text: "hi" },
    {
      seq: 2,
      turn_id: "t0001",
      v: 2,
      kind: "message_chunk",
      message_id: "m1",
      role: "assistant",
      content: { type: "text", text: "hi" },
      _meta: { "vendor.example/x": 1 },
    },
  ]);
});

const AT = "2026-12-01T00:00:00.000Z";
const LOG: readonly Line[] = [
  { seq: 1, turn_id: "t0001", at: AT, kind: "turn_started", model: "m" },
  { seq: 2, turn_id: "t0001", at: AT, kind: "thinking", text: "hm" },
  {
    seq: 3,
    turn_id: "t0001",
    at: AT,
    v: 2,
    kind: "message_chunk",
    message_id: "a",
    role: "thought",
    content: { type: "text", text: "hm" },
  },
  { seq: 4, turn_id: "t0001", at: AT, kind: "assistant", text: "Hello" },
  {
    seq: 5,
    turn_id: "t0001",
    at: AT,
    v: 2,
    kind: "message_chunk",
    message_id: "b",
    role: "assistant",
    content: { type: "text", text: "Hello" },
  },
  { seq: 6, turn_id: "t0001", at: AT, kind: "tool", name: "Bash", content: "{}" },
  {
    seq: 7,
    turn_id: "t0001",
    at: AT,
    v: 2,
    kind: "tool_call",
    tool_call_id: "c",
    name: "Bash",
    status: "in_progress",
  },
  {
    seq: 8,
    turn_id: "t0001",
    at: AT,
    v: 2,
    kind: "plan",
    plan_id: "p",
    entries: [{ content: "x", status: "pending" }],
    _meta: { k: "v" },
  },
  { seq: 9, turn_id: "t0001", at: AT, v: 2, kind: "_vendor_kind", anything: [1, 2] },
  { seq: 10, turn_id: "t0001", at: AT, kind: "usage", usage: USAGE },
  { seq: 11, turn_id: "t0001", at: AT, v: 2, kind: "usage", ...USAGE },
  { seq: 12, turn_id: "t0001", at: AT, kind: "steered", steer_id: "s1" },
  { seq: 13, turn_id: "t0001", at: AT, kind: "turn_ended", status: "success", response: "Hello" },
];

const TODAY = [
  { seq: 1, turn_id: "t0001", at: AT, kind: "turn_started", model: "m" },
  { seq: 4, turn_id: "t0001", at: AT, kind: "assistant", text: "Hello" },
  { seq: 6, turn_id: "t0001", at: AT, kind: "tool", name: "Bash", content: "{}" },
  { seq: 12, turn_id: "t0001", at: AT, kind: "steered", steer_id: "s1" },
  { seq: 13, turn_id: "t0001", at: AT, kind: "turn_ended", status: "success", response: "Hello" },
];

const VOCABULARY_2 = [
  LOG[0],
  LOG[2],
  LOG[4],
  LOG[6],
  LOG[7],
  // A kind this host does not know is kept whole as `other`.
  {
    seq: 9,
    turn_id: "t0001",
    at: AT,
    v: 2,
    kind: "other",
    event: { kind: "_vendor_kind", anything: [1, 2] },
  },
  LOG[10],
  LOG[11],
  LOG[12],
];

const ROUTES = [
  ["here", undefined],
  ["ssh", {}],
  ["pipe", CHOOSING],
] as const;

for (const [route, env] of ROUTES)
  test(`events() over ${route} yields today's stream by default and the vocabulary 2 stream when asked`, async () => {
    const dir = await rig.thread({ mode: "print" });
    await Bun.write(eventsFile(dir), LOG.map((line) => `${JSON.stringify(line)}\n`).join(""));
    let thread = basename(dir);
    if (env !== undefined) {
      await cp(dir, threadPath(reach.there.settings.stateDir, ThreadId(thread)), {
        recursive: true,
      });
      thread = `far-box/${thread}`;
    }
    const client = reach.client(env ?? {});
    const read = async (vocabulary?: 1 | 2) => {
      const seen: unknown[] = [];
      for await (const event of client.events({
        thread,
        all_scope: true,
        replay: true,
        until_idle: true,
        ...(vocabulary === undefined ? {} : { vocabulary }),
      }))
        seen.push(event);
      return seen;
    };
    try {
      expect(await read()).toEqual([...TODAY, { kind: "idle" }]);
      expect(await read(1)).toEqual([...TODAY, { kind: "idle" }]);
      expect(await read(2)).toEqual([...VOCABULARY_2, { kind: "idle" }]);
    } finally {
      await client.close();
    }
  });

for (const [route, env] of ROUTES.slice(1))
  test(`hello over ${route} reports the event vocabularies the host serves`, async () => {
    const client = reach.client(env);
    try {
      expect(ok(await client.device("far-box").call("hello", {}))).toMatchObject({
        vocabularies: [1, 2],
      });
    } finally {
      await client.close();
    }
  });

test("events() refuses a vocabulary it does not serve", async () => {
  const dir = await rig.thread({ mode: "print" });
  const client = reach.client();
  try {
    const stream = client.events({ thread: basename(dir), vocabulary: JSON.parse("3") });
    const refused: unknown = await Array.fromAsync(stream).catch((error: unknown) => error);
    expect(refused).toMatchObject({
      body: { code: "invalid_arguments", message: "vocabulary must be one of 1, 2." },
    });
  } finally {
    await client.close();
  }
});

test("watch prints a vocabulary 2 event as its kind, turn and what it names", () => {
  const events = LOG.flatMap((line) => {
    const entry = parseEntry(JSON.stringify(line));
    return entry === undefined ? [] : (shown(entry, 2) ?? []);
  });
  expect(events.map(eventLine)).toEqual([
    "turn_started t0001 m",
    "message_chunk t0001 a thought hm",
    "message_chunk t0001 b assistant Hello",
    "tool_call t0001 c in_progress Bash",
    "plan t0001 p",
    "other t0001 _vendor_kind",
    "usage t0001 17",
    "steered t0001 s1",
    "turn_ended t0001 success Hello",
  ]);
});

test("a reader of today's lines skips a new-family line even when its fields read as today's", () => {
  const line = JSON.stringify({
    seq: 3,
    turn_id: "t0001",
    at: AT,
    v: 2,
    kind: "notice",
    text: "x",
  });
  expect(parseEvent(line)).toBeUndefined();
  expect(parseEntry(line)).toMatchObject({ v: 2, kind: "notice" });
});

test("a subscription that goes on after a loss, or with its next short read, keeps its vocabulary", () => {
  const resumed = redials({ vocabulary: 2 }, () => 0);
  resumed.heard({ kind: "cursor", seq: 4 });
  expect(resumed.lost(9, "unanswered")).toMatchObject({ options: { vocabulary: 2, from_seq: 10 } });
  expect(nextPoll({ until_idle: true, vocabulary: 2 }, 9)).toEqual({
    until_idle: true,
    vocabulary: 2,
    from_seq: 10,
  });
});

test("the pipe takes a subscription for a vocabulary it serves and no other", () => {
  const frame = (vocabulary: unknown) =>
    callerFrame(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "subscribe",
        params: { thread: "t", vocabulary },
      }),
    );
  expect(frame(2)).toMatchObject({ params: { vocabulary: 2 } });
  expect(frame(3)).toBeUndefined();
});
