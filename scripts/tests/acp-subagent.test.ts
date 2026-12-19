import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { isRecord, waitForFile } from "../src/core/disk/files.ts";
import { parseFacts } from "../src/conformance/protocol.ts";
import { ok, quietAll, refusal, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// fap#11 end to end on the ACP wire: an agent's turn starts a child, the child says something,
// asks permission and finishes. The parent's stream holds one `subagent` row per change and none
// of the child's work; the child is a thread of its own, linked to its parent, whose request a
// caller answers on the child.

const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");
const CHILD = "child-session-1";

const child = (update: Readonly<Record<string, unknown>>) => ({
  send: { method: "session/update", params: { sessionId: CHILD, update } },
});
const parent = (update: Readonly<Record<string, unknown>>) => ({
  send: { method: "session/update", params: { sessionId: "$sessionId", update } },
});

const SCRIPT = [
  parent({
    sessionUpdate: "subagent_update",
    sessionId: CHILD,
    title: "reviewer",
    description: "review the diff",
    state: { state: "running" },
  }),
  child({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "child says hi" },
  }),
  child({
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    title: "edit a.ts",
    kind: "edit",
  }),
  {
    send: {
      id: "ask-1",
      method: "session/request_permission",
      params: {
        sessionId: CHILD,
        toolCall: { toolCallId: "c1", title: "edit a.ts", kind: "edit" },
        options: [
          { optionId: "yes", name: "Allow", kind: "allow_once" },
          { optionId: "no", name: "Reject", kind: "reject_once" },
        ],
      },
    },
  },
  child({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" }),
  parent({ sessionUpdate: "subagent_update", sessionId: CHILD, state: { state: "idle" } }),
];

let rig: Rig;
let client: Harness;
beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

type Line = Readonly<Record<string, unknown>>;
const lines = async (thread: string): Promise<Line[]> => {
  const seen: Line[] = [];
  for await (const event of client.events({
    thread,
    replay: true,
    until_idle: true,
    vocabulary: 2,
  }))
    if (event.kind !== "idle") seen.push(Object.fromEntries(Object.entries(event)));
  return seen;
};

const spawning = (version: 1 | 2, script: readonly unknown[], cancelChildren = false): Harness => {
  const drivers = join(rig.base, "drivers");
  mkdirSync(drivers, { recursive: true });
  writeFileSync(
    join(drivers, "spawning.json"),
    JSON.stringify({
      fap: 1,
      id: "spawning",
      label: "Spawns children",
      wire: "acp",
      command: [FAKE_ACP],
      acp: { versions: [version] },
    }),
  );
  rig.set(
    "FAKE_ACP",
    JSON.stringify({
      caps: version === 2 ? {} : { loadSession: true },
      ...(cancelChildren ? { cancel_children: ["child-c"] } : {}),
      script,
    }),
  );
  return connect({ env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers }, home: rig.base });
};

for (const version of [1, 2] as const)
  test(`a child's work is its own thread, and its request moves the parent's row, on ACP v${version}`, async () => {
    client = spawning(version, SCRIPT);
    const thread = ok(
      await client.thread_create({ harness: "spawning", prompt: "go", requests: "wait" }),
    ).thread.thread;

    // The child's request is on the child, and the parent's row names it while it waits.
    let row: Line | undefined;
    for await (const event of client.events({ thread, replay: true, vocabulary: 2 })) {
      const fields = Object.fromEntries(Object.entries(event));
      if (fields["kind"] === "subagent" && fields["state"] === "requires_action") {
        row = fields;
        break;
      }
    }
    const childThread = String(row?.["thread"]);
    const request_id = String(row?.["request_id"]);
    const read = ok(await client.thread_read({ thread: childThread }));
    const answered = await client.request_answer({
      thread: childThread,
      request_id,
      option_id: "yes",
    });
    ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));

    const parentLines = await lines(thread);
    const childLines = await lines(childThread);
    const rows = parentLines.filter((line) => line["kind"] === "subagent");
    expect({
      answered: answered.kind,
      link: read.thread.subagent,
      pending: read.requests.map((each) => each.request_id),
      states: rows.map((line) => line["state"]),
      rowsNameChild: rows.every((line) => line["thread"] === childThread),
      parentHasChildWork: parentLines.some(
        (line) => line["kind"] === "tool_call" || line["kind"] === "request",
      ),
      childKinds: [...new Set(childLines.map((line) => String(line["kind"])))].toSorted((a, b) =>
        a.localeCompare(b),
      ),
      childTurn: childLines.find((line) => line["kind"] === "turn_ended")?.["status"],
    }).toEqual({
      answered: "ok",
      link: {
        parent_thread: thread,
        parent_turn_id: "t0001",
        native_id: CHILD,
      },
      pending: [request_id],
      states: ["running", "requires_action", "running", "idle"],
      rowsNameChild: true,
      parentHasChildWork: false,
      childKinds: [
        "message_chunk",
        "request",
        "request_resolved",
        "tool_call",
        "turn_ended",
        "turn_started",
      ],
      childTurn: "success",
    });
  }, 60_000);

for (const version of [1, 2] as const) {
  for (const agentEmitsCancelled of [false, true] as const) {
    test(`parent interrupt cancels cancellable child (${agentEmitsCancelled ? "agent emits cancelled" : "host falls back"}) and marks non-cancellable child orphaned on ACP v${version}`, async () => {
      rig.hold();
      rig.set("HARNESS_KIT_RECORD", join(rig.base, "facts.ndjson"));
      client = spawning(
        version,
        [
          parent({
            sessionUpdate: "subagent_update",
            sessionId: "child-c",
            title: "cancellable",
            state: { state: "running" },
            capabilities: { cancel: {} },
          }),
          parent({
            sessionUpdate: "subagent_update",
            sessionId: "child-u",
            title: "uncancellable",
            state: { state: "running" },
          }),
        ],
        agentEmitsCancelled,
      );
      const thread = ok(await client.thread_create({ harness: "spawning", prompt: "go" })).thread
        .thread;

      expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
      const seen = new Set<string>();
      for await (const ev of client.events({ thread, replay: true, vocabulary: 2 })) {
        if (isRecord(ev) && ev["kind"] === "subagent" && typeof ev["native_id"] === "string") {
          seen.add(ev["native_id"]);
          if (seen.has("child-c") && seen.has("child-u")) break;
        }
      }

      ok(await client.thread_interrupt({ thread }));
      const parentRead = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
      expect(parentRead.turn?.status).toBe("interrupted");

      const cancels = parseFacts(await Bun.file(join(rig.base, "facts.ndjson")).text()).flatMap(
        (fact) => {
          if (fact.kind !== "stdin") return [];
          const frame: unknown = JSON.parse(fact.text);
          return isRecord(frame) &&
            frame["method"] === "session/cancel" &&
            isRecord(frame["params"])
            ? [frame["params"]["sessionId"]]
            : [];
        },
      );
      expect(cancels).toContain("child-c");
      expect(cancels).not.toContain("child-u");

      const parentRows = (await lines(thread)).filter((line) => line["kind"] === "subagent");
      const cRows = parentRows.filter((row) => row["native_id"] === "child-c");
      const uRows = parentRows.filter((row) => row["native_id"] === "child-u");
      expect(cRows.filter((row) => row["state"] === "cancelled")).toHaveLength(1);
      expect(cRows.at(-1)?.["orphaned"]).not.toBe(true);
      expect(uRows.at(-1)?.["orphaned"]).toBe(true);

      const cThread = String(cRows.at(-1)?.["thread"]);
      const uThread = String(uRows.at(-1)?.["thread"]);
      expect(ok(await client.thread_read({ thread: cThread })).turn?.status).toBe("canceled");
      expect(ok(await client.thread_read({ thread: uThread })).turn?.status).not.toBe("canceled");
    }, 60_000);
  }
}

for (const version of [1, 2] as const) {
  test(`an idle child cannot be cancelled through a still-running ACP v${version} parent`, async () => {
    rig.hold();
    client = spawning(version, [
      parent({
        sessionUpdate: "subagent_update",
        sessionId: CHILD,
        state: { state: "running" },
        capabilities: { cancel: {} },
      }),
      parent({ sessionUpdate: "subagent_update", sessionId: CHILD, state: { state: "idle" } }),
    ]);
    try {
      const thread = ok(await client.thread_create({ harness: "spawning", prompt: "go" })).thread
        .thread;
      expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
      let id: string | undefined;
      for await (const ev of client.events({ thread, replay: true, vocabulary: 2 })) {
        if (
          isRecord(ev) &&
          ev["kind"] === "subagent" &&
          ev["state"] === "idle" &&
          typeof ev["thread"] === "string"
        ) {
          id = ev["thread"];
          break;
        }
      }
      if (!id) throw new Error("missing idle child");
      const result = await client.entity_cancel({ thread, entity: "subagent", entity_id: id });
      expect(refusal(result)).toEqual({ code: "not_found", reason: "entity_inactive" });
    } finally {
      rig.release();
    }
  }, 60_000);
}

const runningChild = parent({
  sessionUpdate: "subagent_update",
  sessionId: CHILD,
  state: { state: "running" },
  capabilities: { cancel: {} },
});
const childMessage = (text: string) =>
  child({ sessionUpdate: "agent_message", messageId: text, content: [{ type: "text", text }] });
const childIdle = (stopReason: string) =>
  child({ sessionUpdate: "state_update", state: "idle", stopReason });

test("child-scoped state closes each ACP v2 turn once and reports it to the parent", async () => {
  client = spawning(2, [
    runningChild,
    childMessage("first"),
    childIdle("end_turn"),
    childIdle("end_turn"),
    child({ sessionUpdate: "state_update", state: "running" }),
    childMessage("second"),
    childIdle("cancelled"),
    child({ sessionUpdate: "state_update", state: "running" }),
    childMessage("third"),
    child({ sessionUpdate: "state_update", state: "idle", error: { message: "failed" } }),
  ]);
  const thread = ok(await client.thread_create({ harness: "spawning", prompt: "go" })).thread
    .thread;
  const rows = (await lines(thread)).filter((line) => line["kind"] === "subagent");
  const events = await lines(String(rows[0]?.["thread"]));
  expect(
    events
      .filter((line) => line["kind"] === "turn_ended")
      .map((line) => [line["status"], line["response"]]),
  ).toEqual([
    ["success", "first"],
    ["canceled", "second"],
    ["error", "third"],
  ]);
  expect(events.filter((line) => line["kind"] === "turn_started")).toHaveLength(3);
  expect(rows.map((line) => line["state"])).toEqual([
    "running",
    "idle",
    "running",
    "cancelled",
    "running",
    "failed",
  ]);
}, 60_000);

test("interrupting the parent cannot cancel a child after its own ACP v2 idle", async () => {
  rig.hold();
  client = spawning(2, [
    runningChild,
    childMessage("done"),
    childIdle("end_turn"),
    parent({ sessionUpdate: "subagent_update", sessionId: CHILD, title: "barrier" }),
  ]);
  try {
    const thread = ok(await client.thread_create({ harness: "spawning", prompt: "go" })).thread
      .thread;
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
    let id: string | undefined;
    for await (const event of client.events({ thread, replay: true, vocabulary: 2 })) {
      if (
        isRecord(event) &&
        event["kind"] === "subagent" &&
        event["title"] === "barrier" &&
        typeof event["thread"] === "string"
      ) {
        id = event["thread"];
        break;
      }
    }
    if (!id) throw new Error("missing barrier");
    ok(await client.thread_interrupt({ thread }));
    await lines(thread);
    expect(ok(await client.thread_read({ thread: id })).turn).toMatchObject({
      status: "success",
      response: "done",
    });
  } finally {
    rig.release();
  }
}, 60_000);

for (const version of [1, 2] as const)
  test(`nested work stays on the grandchild on ACP v${version}`, async () => {
    const nested = "nested-session";
    const announce = (state: string) =>
      child({ sessionUpdate: "subagent_update", sessionId: nested, state: { state } });
    client = spawning(version, [
      SCRIPT[0],
      announce("running"),
      // A conflicting announcement must not move this session to another parent.
      parent({ sessionUpdate: "subagent_update", sessionId: nested, title: "conflict" }),
      {
        send: {
          method: "session/update",
          params: {
            sessionId: nested,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "nested output" },
            },
          },
        },
      },
      announce("idle"),
      SCRIPT.at(-1),
    ]);
    const root = ok(await client.thread_create({ harness: "spawning", prompt: "go" })).thread
      .thread;
    ok(await client.thread_read({ thread: root, wait_ms: WAIT_MS }));
    const rootLines = await lines(root);
    expect(JSON.stringify(rootLines)).not.toContain("nested output");
    expect(
      rootLines.filter((row) => row["kind"] === "subagent").map((row) => row["native_id"]),
    ).toEqual([CHILD, CHILD]);
    const direct = String(rootLines.find((row) => row["kind"] === "subagent")?.["thread"]);
    const directLines = await lines(direct);
    expect(JSON.stringify(directLines)).not.toContain("nested output");
    const rows = directLines.filter((row) => row["kind"] === "subagent");
    const thread = String(rows[0]?.["thread"]);
    expect(rows.map((row) => row["state"])).toEqual(["running", "idle"]);
    expect(ok(await client.thread_read({ thread })).thread.subagent).toEqual({
      parent_thread: direct,
      parent_turn_id: "t0001",
      native_id: nested,
    });
    expect((await lines(thread)).find((row) => row["kind"] === "turn_ended")).toMatchObject({
      status: "success",
      response: "nested output",
    });
  }, 60_000);

const nestedRunning = child({
  sessionUpdate: "subagent_update",
  sessionId: "leaf",
  state: { state: "running" },
  capabilities: { cancel: {} },
});

const childRow = async (thread: string, state: string) => {
  for await (const event of client.events({ thread, replay: true, vocabulary: 2 })) {
    const row = Object.fromEntries(Object.entries(event));
    if (row["kind"] === "subagent" && row["state"] === state) return row;
  }
  throw new Error(`missing ${state} subagent`);
};

for (const version of [1, 2] as const) {
  test(`nested permission is answered on the leaf via the root runner on ACP v${version}`, async () => {
    client = spawning(version, [
      runningChild,
      nestedRunning,
      {
        send: {
          id: "nested-ask",
          method: "session/request_permission",
          params: {
            sessionId: "leaf",
            toolCall: { toolCallId: "edit", title: "edit a.ts", kind: "edit" },
            options: [{ optionId: "no", name: "Reject", kind: "reject_once" }],
          },
        },
      },
      child({ sessionUpdate: "subagent_update", sessionId: "leaf", state: { state: "idle" } }),
      SCRIPT.at(-1),
    ]);
    const root = ok(
      await client.thread_create({ harness: "spawning", prompt: "go", requests: "wait" }),
    ).thread.thread;
    const direct = String((await childRow(root, "running"))["thread"]);
    const row = await childRow(direct, "requires_action");
    const thread = String(row["thread"]);
    const request_id = String(row["request_id"]);
    expect(ok(await client.thread_read({ thread })).requests.map((r) => r.request_id)).toEqual([
      request_id,
    ]);
    ok(await client.request_answer({ thread, request_id, option_id: "no" }));
    ok(await client.thread_read({ thread: root, wait_ms: WAIT_MS }));
    expect((await lines(thread)).map((r) => r["kind"])).toContain("request_resolved");
    expect((await lines(root)).map((r) => r["state"])).not.toContain("requires_action");
  }, 60_000);

  test(`nested cancellation and interrupt settle leaves before their parent on ACP v${version}`, async () => {
    rig.hold();
    client = spawning(version, [runningChild, nestedRunning]);
    try {
      const root = ok(await client.thread_create({ harness: "spawning", prompt: "go" })).thread
        .thread;
      expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
      const direct = String((await childRow(root, "running"))["thread"]);
      const leaf = String((await childRow(direct, "running"))["thread"]);
      const cancel = { entity: "subagent", entity_id: leaf } as const;
      expect(refusal(await client.entity_cancel({ thread: root, ...cancel })).reason).toBe(
        "entity_unknown",
      );
      ok(await client.entity_cancel({ thread: direct, ...cancel }));
      ok(await client.thread_interrupt({ thread: root }));
      await lines(root);
      expect((await lines(direct)).map((row) => row["state"] ?? row["kind"])).toEqual([
        "turn_started",
        "running",
        "cancelled",
        "turn_ended",
      ]);
      expect(ok(await client.thread_read({ thread: leaf })).turn?.status).toBe("canceled");
    } finally {
      rig.release();
    }
  }, 60_000);
}
