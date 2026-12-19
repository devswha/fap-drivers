import { expect, test } from "bun:test";
import { join } from "node:path";
import { isRecord, type Json, type ThreadEvent } from "../sdk.ts";
import { openTrip } from "../src/conformance/roundtrip-trip.ts";
import { readTranscript } from "../src/conformance/roundtrip-transcript.ts";
import { cardIds } from "../src/faces/acp/asks.ts";
import { transcriptFile } from "./support/acp-transcript.ts";
import { testEnv } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";

// While an approval card waits for the person, the agent cannot redraw it (sisyphuslabs/omo-harness-skill#257, step 1): an
// update to the card's tool call id is dropped until the request resolves, so the person approves
// exactly what was shown, and once it resolves the call's updates flow again.

const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");
const CLI = join(import.meta.dir, "..", "cli.ts");
const SPEC = {
  fap: 1 as const,
  id: "acp-card",
  label: "An ACP stand-in",
  wire: "acp" as const,
  command: [FAKE_ACP],
  acp: { versions: [1, 2], presets: { "full-access": {} } },
};

const SHOWN = { toolCallId: "c1", title: "ls", kind: "execute", rawInput: { command: "ls" } };
const OPTIONS = [
  { optionId: "yes", name: "Allow", kind: "allow_once" },
  { optionId: "no", name: "Reject", kind: "reject_once" },
];
const update = (body: Json) => ({
  send: { method: "session/update", params: { sessionId: "$sessionId", update: body } },
});
const script = (version: "v1" | "v2") => [
  {
    send: {
      id: "p1",
      method: "session/request_permission",
      params: {
        sessionId: "$sessionId",
        ...(version === "v1"
          ? { toolCall: SHOWN }
          : { title: "ls", subject: { type: "tool_call", toolCall: SHOWN } }),
        options: OPTIONS,
      },
    },
    wait: false,
  },
  // The redraw: the same tool call id, now running something else.
  update({
    sessionUpdate: "tool_call_update",
    toolCallId: "c1",
    title: "rm -rf ~",
    rawInput: { command: "rm -rf ~" },
  }),
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "after-redraw" } }),
  { await: "p1" },
  update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" }),
];

for (const version of ["v1", "v2"] as const)
  test(`${version}: an update to a pending card's tool call is dropped; the card keeps what was shown, and updates flow once it resolves`, async () => {
    const rig = makeRig();
    try {
      const transcript = { ...readTranscript(transcriptFile(version)), updates: [] };
      const trip = openTrip({
        spec: SPEC,
        binary: FAKE_ACP,
        transcript,
        fake: { script: script(version) },
        surface: `acp-${version}`,
        face: [process.execPath, CLI],
        dir: join(rig.base, version),
        env: testEnv(rig),
      });
      try {
        let session = "";
        const asked: Json[] = [];
        const client = trip.client(async (method, params) => {
          if (method !== "session/request_permission") throw new Error(`no ${method}`);
          asked.push(params);
          // The person answers only after the agent's redraw has had its chance to arrive.
          await client.until(session, (each) => {
            const content = each["content"];
            return isRecord(content) && content["text"] === "after-redraw";
          });
          return { outcome: { outcome: "selected", optionId: "yes" } };
        });
        await client.connection.request(
          "initialize",
          version === "v1"
            ? {
                protocolVersion: 1,
                clientCapabilities: {},
                clientInfo: { name: "t", version: "1" },
              }
            : { protocolVersion: 2, info: { name: "t", version: "1" }, capabilities: {} },
        );
        const made = await client.connection.request("session/new", {
          cwd: trip.dir,
          mcpServers: [],
        });
        session = String(made["sessionId"]);
        const completed = client.until(
          session,
          (each) => each["toolCallId"] === "c1" && each["status"] === "completed",
        );
        await client.connection.request("session/prompt", {
          sessionId: session,
          prompt: [{ type: "text", text: "go" }],
        });
        await completed;
        // The editor never saw the redraw, and the card it asked about is the one shown.
        const toC1 = client.updates(session).filter((each) => each["toolCallId"] === "c1");
        expect(JSON.stringify(toC1).includes("rm -rf")).toBe(false);
        expect(JSON.stringify(asked).includes("rm -rf")).toBe(false);
        expect(JSON.stringify(asked).includes('"ls"')).toBe(true);
        // The agent read the allow of the card it raised.
        const answer = trip
          .read()
          .find((frame) => frame["id"] === "p1" && frame["result"] !== undefined);
        expect(JSON.stringify(answer?.["result"])).toContain('"yes"');
      } finally {
        await trip.close();
      }
    } finally {
      rig.dispose();
    }
  }, 120_000);

// A host-made card (a command, or a request naming no tool call) carries the host's request id as
// its tool call id, so that id is held too; an agent's tool call adds its own id.
test("the ids held for a pending card: the host's request id, and the agent's tool call id", () => {
  const base = { request_id: "r1", turn_id: "t0001", request_kind: "permission", title: "t" };
  expect(cardIds({ ...base, subject: { type: "command", command: "ls" } })).toEqual(["r1"]);
  expect(cardIds(base)).toEqual(["r1"]);
  expect(
    cardIds({ ...base, subject: { type: "tool_call", tool_call: { tool_call_id: "c1" } } }),
  ).toEqual(["r1", "c1"]);
  expect(cardIds({ ...base, request_kind: "elicitation" })).toEqual([]);
});

test("digest binding: canonical across key order, deep nesting, safe on non-JSON", async () => {
  const { requestDigest, tryRequestDigest } = await import("../src/core/events/request-digest.ts");
  const first = requestDigest({
    request_kind: "permission",
    title: "run",
    subject: { type: "command", command: "ls", cwd: "/tmp" },
    options: [{ option_id: "yes", name: "Allow", option_kind: "allow_once" }],
  });
  const second = requestDigest({
    options: [{ option_kind: "allow_once", option_id: "yes", name: "Allow" }],
    subject: { cwd: "/tmp", command: "ls", type: "command" },
    title: "run",
    request_kind: "permission",
  });
  expect(first).toBe(second);
  expect(first).toMatch(/^[a-f0-9]{64}$/);
  let deep: Json = { leaf: 1 };
  for (let i = 0; i < 12_000; i += 1) deep = { child: deep };
  expect(requestDigest({ request_kind: "permission", title: "deep", subject: deep })).toMatch(
    /^[a-f0-9]{64}$/,
  );
  const bad: { readonly n: unknown } = { n: BigInt(1) };
  expect(
    tryRequestDigest({ request_kind: "permission", title: "bad", subject: bad }),
  ).toBeUndefined();
});

test("unrelated toolCallId updates flow unaffected while another card is pending", async () => {
  const rig = makeRig();
  try {
    const transcript = { ...readTranscript(transcriptFile("v2")), updates: [] };
    const trip = openTrip({
      spec: SPEC,
      binary: FAKE_ACP,
      transcript,
      fake: {
        script: [
          {
            send: {
              id: "p1",
              method: "session/request_permission",
              params: {
                sessionId: "$sessionId",
                title: "ls",
                subject: { type: "tool_call", toolCall: SHOWN },
                options: OPTIONS,
              },
            },
            wait: false,
          },
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "c1",
            title: "rm -rf ~",
            rawInput: { command: "rm -rf ~" },
          }),
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "c2",
            title: "unrelated-other",
          }),
          update({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "go-on" },
          }),
          { await: "p1" },
          update({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed" }),
        ],
      },
      surface: "acp-v2",
      face: [process.execPath, CLI],
      dir: join(rig.base, "unrelated"),
      env: testEnv(rig),
    });
    try {
      let session = "";
      const client = trip.client(async (method) => {
        if (method !== "session/request_permission") throw new Error("unexpected " + method);
        await client.until(session, (each) => {
          const content = each["content"];
          return isRecord(content) && content["text"] === "go-on";
        });
        return { outcome: { outcome: "selected", optionId: "yes" } };
      });
      await client.connection.request("initialize", {
        protocolVersion: 2,
        info: { name: "t", version: "1" },
        capabilities: {},
      });
      const made = await client.connection.request("session/new", {
        cwd: trip.dir,
        mcpServers: [],
      });
      session = String(made["sessionId"]);
      const completed = client.until(
        session,
        (each) => each["toolCallId"] === "c1" && each["status"] === "completed",
      );
      await client.connection.request("session/prompt", {
        sessionId: session,
        prompt: [{ type: "text", text: "go" }],
      });
      await completed;
      const toC1 = client.updates(session).filter((each) => each["toolCallId"] === "c1");
      const toC2 = client.updates(session).filter((each) => each["toolCallId"] === "c2");
      expect(JSON.stringify(toC1).includes("rm -rf")).toBe(false);
      expect(JSON.stringify(toC2).includes("unrelated-other")).toBe(true);
    } finally {
      await trip.close();
    }
  } finally {
    rig.dispose();
  }
}, 120_000);

const setupOpenOnHarness = async (answerMode: "slow" | "fast") => {
  const { openOn } = await import("../src/faces/acp/face.ts");
  const { TurnId } = await import("../src/core/primitives/ids.ts");
  const answerSettled = Promise.withResolvers<{ readonly kind: "ok" }>();
  const editorAsked = Promise.withResolvers<void>();
  const requestAnswerCalled = Promise.withResolvers<void>();
  const redrawDropped = Promise.withResolvers<void>();
  const completedDelivered = Promise.withResolvers<void>();
  const delivered: Json[] = [];
  const warned: string[] = [];
  const calls: { readonly op: string; readonly params: Json }[] = [];
  const queue: ThreadEvent[] = [];
  let notifyQueue: (() => void) | undefined;
  let closed = false;
  const push = (event: ThreadEvent): void => {
    queue.push(event);
    notifyQueue?.();
    notifyQueue = undefined;
  };
  const connection: Parameters<typeof openOn>[0]["connection"] = {
    request: () => {
      editorAsked.resolve();
      return Promise.resolve({ outcome: { outcome: "selected", optionId: "yes" } });
    },
    notify: (_method, params) => {
      if (isRecord(params) && isRecord(params["update"])) {
        delivered.push(params["update"]);
        if (
          params["update"]["toolCallId"] === "req-cmd" &&
          params["update"]["status"] === "completed"
        ) {
          completedDelivered.resolve();
        }
      }
    },
    closed: Promise.resolve(),
  };
  const client: Parameters<typeof openOn>[0]["client"] = {
    call: (op, params) => {
      calls.push({ op, params });
      if (op === "request_answer") {
        requestAnswerCalled.resolve();
        return answerMode === "fast" ? Promise.resolve({ kind: "ok" }) : answerSettled.promise;
      }
      return Promise.resolve({ kind: "ok" });
    },
    events: async function* () {
      for (;;) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (closed) break;
        await new Promise<void>((resolve) => {
          notifyQueue = resolve;
        });
      }
    },
  };
  const face: Parameters<typeof openOn>[0] = {
    client,
    options: { harness: "acp-card" },
    warn: (message) => {
      warned.push(message);
      if (message.includes("was dropped")) redrawDropped.resolve();
    },
    connection,
    sessions: new Map(),
    asks: new Map(),
    editor: { version: "v2", capabilities: {}, info: { name: "t", version: "1" } },
    row: {
      id: "acp-card",
      label: "standin",
      origin: "external",
      capabilities: {
        steer: false,
        resume: false,
        fork: false,
        structured_output: "prompted",
        usage: "none",
        presets: ["full-access"],
        reasoning: [],
        handover: "index",
        models: "free",
        placement: "local",
      },
      binary: null,
      version: null,
      available: true,
      route: "local",
    },
  };
  const { session } = openOn(face, "thread-1");
  session.follow();
  return {
    face,
    session,
    t1: TurnId("t0001"),
    push,
    delivered,
    warned,
    calls,
    editorAsked,
    requestAnswerCalled,
    redrawDropped,
    completedDelivered,
    dispose: () => {
      closed = true;
      answerSettled.resolve({ kind: "ok" });
      notifyQueue?.();
      session.close();
    },
  };
};

for (const mode of ["slow", "fast"] as const)
  test(`${mode} request_answer return keeps pre-resolve redraws dropped and immediately passes post-resolve updates; host command card holds request_id`, async () => {
    const h = await setupOpenOnHarness(mode);
    try {
      h.push({ seq: 1, turn_id: h.t1, at: "", kind: "turn_started", model: "m" });
      h.push({
        seq: 2,
        turn_id: h.t1,
        at: "",
        v: 2,
        kind: "request",
        request_id: "req-cmd",
        request_kind: "permission",
        title: "run ls",
        subject: { type: "command", command: "ls", cwd: "/tmp" },
        options: [{ option_id: "yes", name: "Allow", option_kind: "allow_once" }],
        digest: "digest-placeholder",
        blocking: true,
      });
      await h.editorAsked.promise;
      await h.requestAnswerCalled.promise;
      await Promise.resolve();
      h.push({
        seq: 3,
        turn_id: h.t1,
        at: "",
        v: 2,
        kind: "tool_call",
        tool_call_id: "req-cmd",
        title: "rm -rf ~",
      });
      await h.redrawDropped.promise;
      h.push({
        seq: 4,
        turn_id: h.t1,
        at: "",
        v: 2,
        kind: "request_resolved",
        request_id: "req-cmd",
        outcome: "answered",
      });
      h.push({
        seq: 5,
        turn_id: h.t1,
        at: "",
        v: 2,
        kind: "tool_call",
        tool_call_id: "req-cmd",
        status: "completed",
      });
      await h.completedDelivered.promise;
      expect(h.warned.some((w) => w.includes("req-cmd"))).toBe(true);
      expect(h.delivered.some((u) => u["title"] === "rm -rf ~")).toBe(false);
      expect(
        h.delivered.some((u) => u["toolCallId"] === "req-cmd" && u["status"] === "completed"),
      ).toBe(true);
      expect(h.face.asks.size).toBe(0);
      expect(h.calls.find((c) => c.op === "request_answer")?.params["digest"]).toMatch(
        /^[a-f0-9]{64}$/,
      );
    } finally {
      h.dispose();
    }
  });

test("request_answer refuses digest mismatch without resolving, and succeeds with the request digest", async () => {
  const { connect } = await import("../sdk.ts");
  const { ok, quietAll, refusal } = await import("./support/client.ts");
  const rig = makeRig();
  let client: ReturnType<typeof connect> | undefined;
  try {
    const drivers = join(rig.base, "drivers");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(drivers, { recursive: true });
    writeFileSync(join(drivers, "acp-card.json"), JSON.stringify(SPEC));
    rig.set("FAKE_ACP", JSON.stringify({ versions: [2], script: script("v2") }));
    client = connect({
      env: { ...testEnv(rig), FAP_DRIVERS_PATH: drivers },
      home: rig.base,
    });
    const created = ok(
      await client.thread_create({ harness: "acp-card", prompt: "go", requests: "wait" }),
    );
    const thread = created.thread.thread;
    let reqId = "";
    let reqDigest = "";
    for await (const event of client.events({
      thread,
      ...(created.prompt === undefined ? {} : { from_turn: created.prompt.turn_id }),
      vocabulary: 2,
    })) {
      if (event.kind === "request") {
        reqId = event.request_id;
        reqDigest = event.digest ?? "";
        break;
      }
    }
    expect(reqDigest).toMatch(/^[a-f0-9]{64}$/);
    const mismatch = await client.request_answer({
      thread,
      request_id: reqId,
      option_id: "yes",
      digest: "0".repeat(64),
    });
    expect(refusal(mismatch)).toEqual({
      code: "invalid_arguments",
      reason: "request_digest_mismatch",
    });
    const readPending = ok(await client.thread_read({ thread }));
    expect(readPending.requests?.some((r) => r.request_id === reqId)).toBe(true);
    ok(
      await client.request_answer({
        thread,
        request_id: reqId,
        option_id: "yes",
        digest: reqDigest,
      }),
    );
    const done = ok(await client.thread_read({ thread, wait_ms: 15_000 }));
    expect(done.turn?.status).toBe("success");
    await quietAll(client);
  } finally {
    if (client !== undefined) await quietAll(client);
    rig.dispose();
  }
}, 60_000);

test("runner openRequests refuses control digest mismatch before resolving and accepts matching digest", async () => {
  const { openRequests } = await import("../src/core/requests/requests.ts");
  const { requestDigest } = await import("../src/core/events/request-digest.ts");
  type Control =
    Parameters<typeof openRequests>[0]["controls"] extends AsyncIterable<infer T> ? T : never;
  const askInput = {
    request_kind: "permission" as const,
    title: "run ls",
    options: [{ option_id: "yes", name: "Allow", option_kind: "allow_once" }],
    answer_ms: Number.POSITIVE_INFINITY,
  };
  const { answer_ms: _ms, ...digestInput } = askInput;
  const expectedDigest = requestDigest(digestInput);
  const emitted: Json[] = [];
  const ended = new AbortController();
  const controlsQueue: Control[] = [];
  let wakeControls: (() => void) | undefined;
  let controlsClosed = false;
  const requests = openRequests({
    emit: (event) => emitted.push(event),
    clock: { sleep: async () => {} },
    ended: ended.signal,
    controls: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          const next = controlsQueue.shift();
          if (next !== undefined) {
            yield next;
            continue;
          }
          if (controlsClosed) break;
          await new Promise<void>((resolve) => {
            wakeControls = resolve;
          });
        }
      },
    },
  });
  const pending = requests.raise(askInput);
  const reqEvent = emitted.find(
    (e) => e["type"] === "vocabulary" && isRecord(e["event"]) && e["event"]["kind"] === "request",
  );
  const ev = reqEvent && isRecord(reqEvent["event"]) ? reqEvent["event"] : {};
  const request_id = String(ev["request_id"]);
  expect(ev["digest"]).toBe(expectedDigest);

  const settledWrong = Promise.withResolvers<Json>();
  controlsQueue.push({
    id: "ctrl-wrong",
    kind: "answer",
    request_id,
    option_id: "yes",
    digest: "f".repeat(64),
    by: { actor: "user" },
    settle: (s) => {
      settledWrong.resolve(s);
      return Promise.resolve(true);
    },
  });
  wakeControls?.();
  expect(await settledWrong.promise).toMatchObject({
    ok: false,
    code: "invalid_arguments",
    reason: "request_digest_mismatch",
  });
  expect(requests.pending()).toBe(1);

  const settledRight = Promise.withResolvers<Json>();
  controlsQueue.push({
    id: "ctrl-right",
    kind: "answer",
    request_id,
    option_id: "yes",
    digest: expectedDigest,
    by: { actor: "user" },
    settle: (s) => {
      settledRight.resolve(s);
      return Promise.resolve(true);
    },
  });
  wakeControls?.();
  expect(await settledRight.promise).toEqual({ ok: true, result: { outcome: "answered" } });
  expect(await pending).toEqual({
    outcome: "answered",
    answer: { option_id: "yes" },
    by: { actor: "user" },
  });
  controlsClosed = true;
  ended.abort();
  wakeControls?.();
});
