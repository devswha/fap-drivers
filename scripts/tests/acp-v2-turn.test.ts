import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { KIT_ENV, parseFacts } from "../src/conformance/protocol.ts";
import { signalProcess } from "../src/core/child.ts";
import { isRecord, waitForFile } from "../src/core/files.ts";
import { TurnId } from "../src/core/ids.ts";
import { isAlive, readLock } from "../src/core/lock.ts";
import { turnFiles } from "../src/core/turns.ts";
import { ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";
import type { Frame } from "../src/driver/specs.ts";
import { acpDriver, grantedCapabilities } from "../src/driver/acp.ts";
import { requireCapability, type Capabilities } from "../src/driver/capabilities.ts";
import { kit } from "../src/driver/kit.ts";
import { recoverTurn } from "../src/wire/acp/recover.ts";
import type { Session } from "../src/wire/acp/session.ts";
import { acpWire, turnKey } from "../src/wire/acp/spec.ts";
import { finishTurn, reduceTurn, type AcpTurn } from "../src/wire/acp/turn.ts";
import { newFold } from "../src/wire/acp/updates.ts";
import { foldUpdateV2 } from "../src/wire/acp/updates-v2.ts";

// The v2 turn, frame by frame: where it ends, what an ended turn says, what a steer sends, and
// what recovery makes of a dead runner's record and the agent's state snapshot.

const session: Session = {
  id: "s1",
  granted: { recover: true },
  steering: false,
  options: { current: [] },
  told: { done: true },
  refused: [],
  cost: { usd: undefined },
};
const begun = (): AcpTurn => ({
  id: "p1",
  version: "v2",
  session,
  fold: newFold("t0001"),
  text: "",
});
const reply: Frame = { jsonrpc: "2.0", id: "p1", result: { messageId: "m1" } };
const update = (body: Frame): Frame => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: { sessionId: "s1", update: body },
});
const running = update({ sessionUpdate: "state_update", state: "running" });
const idle = (rest: Frame = {}) =>
  update({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", ...rest });
const said = update({
  sessionUpdate: "agent_message_chunk",
  messageId: "a1",
  content: { type: "text", text: "done" },
});

const play = (frames: readonly Frame[], from: AcpTurn = begun()): AcpTurn =>
  frames.reduce<AcpTurn>((state, frame) => reduceTurn(state, frame)[0], from);

test("a v2 turn ends at the first idle after its work, once the prompt's reply is in", () => {
  expect(play([reply, running, said, idle()]).result).toMatchObject({ stopReason: "end_turn" });
  // A repeated snapshot of the last turn's end, before this turn's work, ends nothing.
  expect(play([reply, idle({ stopReason: "cancelled" })]).result).toBeUndefined();
  expect(play([reply, idle({ stopReason: "cancelled" }), running, idle()]).result).toMatchObject({
    stopReason: "end_turn",
  });
  // Work and its end read before the reply end the turn when the reply comes.
  const early = play([running, idle()]);
  expect(early.result).toBeUndefined();
  expect(play([reply], early).result).toMatchObject({ stopReason: "end_turn" });
});

test("an idle state's error is the turn's error, and its state event keeps it with the usage", async () => {
  const error = { code: -32000, message: "Authentication required: sign in" };
  const usage = { inputTokens: 1, outputTokens: 2, totalTokens: 3 };
  const ended = play([reply, running, idle({ stopReason: "error", error, usage })]);

  expect(await finishTurn(ended)).toMatchObject({
    status: "error",
    harness_status: "error",
    error: "Authentication required: sign in",
  });
  expect(
    foldUpdateV2({ sessionUpdate: "state_update", state: "idle", error, usage }, newFold("t")),
  ).toEqual({
    kind: "state",
    state: "idle",
    error: { code: -32000, message: "Authentication required: sign in" },
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
  });
});

test("v1's own variants are kept whole on v2, where the schema has none of them", () => {
  for (const sessionUpdate of ["tool_call", "plan", "current_mode_update"]) {
    const variant = { sessionUpdate, extra: 1 };
    expect(foldUpdateV2(variant, newFold("t"))).toEqual({ kind: "other", update: variant });
  }
});

const launch = () => ({ argv: [], env: {} });

test("a v2 steer is a second prompt carrying every block in ACP's names", () => {
  const image = { type: "image", data: "aGk=", mime_type: "image/png" };
  const steer = acpWire("v2", {}, launch).steer?.({ id: "s", text: "", content: [image] }, begun());
  expect(steer?.send).toMatchObject({
    method: "session/prompt",
    params: { prompt: [{ type: "image", data: "aGk=", mimeType: "image/png" }] },
  });
});

test("only the v2 surface recovers a turn, and a spec naming no versions lists v1 first", () => {
  expect(acpWire("v1", {}, launch).recover).toBeUndefined();
  expect(acpWire("v2", {}, launch).recover).toBeDefined();
  const spec = { fap: 1, id: "plain", label: "Plain", wire: "acp", command: ["agent"] } as const;
  expect(acpDriver(spec, kit).surfaces?.map((surface) => surface.id)).toEqual(["acp-v1", "acp-v2"]);
});

// An agent that answers session/status with `snapshot` and records that it was asked.
const statusOf = (snapshot: Frame | undefined) => {
  const asked: string[] = [];
  const ask = async (make: (id: string) => { readonly send: Frame }) => {
    asked.push(String(make("q").send["method"]));
    return { jsonrpc: "2.0", id: "q", result: snapshot === undefined ? {} : { state: snapshot } };
  };
  return { ask, asked };
};
const turn = { turn_id: "t0002", message: "two", model: "m" };
const recorded = (frames: readonly Frame[]) => ({
  lines: frames.map((frame) => JSON.stringify(frame)),
  stderr: "",
  steps: [],
});
const idleSnapshot = { state: "idle", stopReason: "end_turn" };

test("a turn whose prompt the agent never accepted is lost, whatever its snapshot says", async () => {
  const agent = statusOf(idleSnapshot);
  const found = await recoverTurn(turn, recorded([idle()]), agent.ask, session);
  expect(found).toBeUndefined();
  expect(agent.asked).toEqual([]);
});

test("an accepted turn ends with the agent's idle snapshot only when it names a stop reason", async () => {
  const accepted = recorded([{ jsonrpc: "2.0", id: "x", result: { messageId: "m2" } }, said]);
  const named = await recoverTurn(turn, accepted, statusOf(idleSnapshot).ask, session);
  expect(named).toMatchObject({
    kind: "finished",
    outcome: { status: "success", harness_status: "end_turn", response: "done" },
  });
  for (const snapshot of [{ state: "idle" }, { state: "running" }, undefined]) {
    expect(await recoverTurn(turn, accepted, statusOf(snapshot).ask, session)).toBeUndefined();
  }
});

test("a record's idle without a stop reason ends nothing: the turn is lost", async () => {
  const record = recorded([
    { jsonrpc: "2.0", id: "x", result: { messageId: "m2" } },
    running,
    update({ sessionUpdate: "state_update", state: "idle" }),
  ]);
  expect(await recoverTurn(turn, record, statusOf({ state: "idle" }).ask, session)).toBeUndefined();
});

test("a turn whose end reached the dead runner's record ends so, without asking", async () => {
  const agent = statusOf(undefined);
  const record = recorded([
    { jsonrpc: "2.0", id: "x", result: { messageId: "m2" } },
    running,
    said,
    idle(),
  ]);
  const notices: unknown[] = [];
  expect(
    await recoverTurn(turn, record, agent.ask, session, (event) => notices.push(event)),
  ).toMatchObject({
    kind: "finished",
    outcome: { status: "success", response: "done" },
  });
  expect(agent.asked).toEqual([]);
  expect(notices).toEqual([]);
});

test("a turn's key stays within ACP's 255 characters, whatever the agent's session id", () => {
  expect(turnKey("s1", "t0001")).toBe("s1:t0001");
  const long = turnKey("x".repeat(300), "t0001");
  expect(long.length).toBeLessThanOrEqual(255);
  expect(long.endsWith(":t0001")).toBe(true);
});

// The cut turn's record also holds the next runner's frames: its agent's initialize reply and the
// state snapshot it sends on session/resume. Those are the new agent's, not the dead runner's.
const deadThenNew = recorded([
  { jsonrpc: "2.0", id: "x", result: { messageId: "m2" } },
  running,
  said,
  { jsonrpc: "2.0", id: "i", result: { protocolVersion: 2, capabilities: {} } },
  idle(),
]);

test("a snapshot the next runner's agent sends on resume ends nothing", async () => {
  const silent = { ...session, granted: {} };
  expect(await recoverTurn(turn, deadThenNew, statusOf(undefined).ask, silent)).toBeUndefined();
});

test("a cut turn whose record stops short of its idle is asked of session/status", async () => {
  const agent = statusOf(idleSnapshot);
  expect(await recoverTurn(turn, deadThenNew, agent.ask, session)).toMatchObject({
    kind: "finished",
    outcome: { status: "success", harness_status: "end_turn", response: "done" },
  });
  expect(agent.asked).toEqual(["session/status"]);
});

const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");

test("ohs#199: v2 recovery ends a live orphan uniformly and logs a warning notice whether or not it exited first", async () => {
  const runScenario = async (waitForExitFirst: boolean) => {
    const localRig = makeRig();
    const drivers = join(localRig.base, "drivers");
    mkdirSync(drivers, { recursive: true });
    writeFileSync(
      join(drivers, "v2rec.json"),
      JSON.stringify({
        fap: 1,
        id: "v2rec",
        label: "ACP v2 recovery",
        wire: "acp",
        command: [FAKE_ACP],
        acp: { versions: [2], presets: { auto: {}, "full-access": {} } },
      }),
    );
    const hold = join(localRig.base, "reply.hold");
    localRig.set(KIT_ENV.mode, "hold_reply");
    localRig.set(KIT_ENV.hold, hold);
    localRig.set(KIT_ENV.record, join(localRig.base, "facts.ndjson"));
    localRig.set("FAKE_ACP", JSON.stringify({ versions: [2], caps: { session: { status: {} } } }));
    const client = connect({
      env: { ...testEnv(localRig), OMO_HARNESS_DRIVERS: drivers },
      home: localRig.base,
    });
    try {
      const created = ok(
        await client.thread_create({ harness: "v2rec", prompt: "hello recovery" }),
      );
      const thread = created.thread.thread;
      const threadDir = join(localRig.base, "state", "threads", thread);
      const raw = turnFiles(threadDir, TurnId("t0001")).raw;
      const deadline = Date.now() + WAIT_MS;
      while (Date.now() < deadline) {
        if (existsSync(raw) && readFileSync(raw, "utf8").includes("acp: hello recovery")) break;
        await Bun.sleep(20);
      }
      expect(existsSync(raw) && readFileSync(raw, "utf8").includes("acp: hello recovery")).toBe(
        true,
      );
      expect(await waitForFile(`${hold}.reply-held`, WAIT_MS)).toBe(true);

      const lock = await readLock(threadDir);
      expect(lock?.pid).toBeNumber();
      expect(lock?.child_pid).toBeNumber();
      const runnerPid = lock?.pid ?? 0;
      const agentPid = lock?.child_pid ?? 0;
      signalProcess(runnerPid, "SIGKILL");
      const killDeadline = Date.now() + WAIT_MS;
      while (Date.now() < killDeadline && isAlive(runnerPid)) await Bun.sleep(20);
      expect(isAlive(runnerPid)).toBe(false);

      const result1Path = turnFiles(threadDir, TurnId("t0001")).result;
      if (waitForExitFirst) {
        writeFileSync(hold, "");
        const exitDeadline = Date.now() + WAIT_MS;
        while (Date.now() < exitDeadline && isAlive(agentPid)) await Bun.sleep(20);
        expect(isAlive(agentPid)).toBe(false);
      } else {
        // Keep the first orphan alive through thread_send takeover; release hold only after t0001 recovers.
        expect(isAlive(agentPid)).toBe(true);
      }

      ok(await client.thread_send({ thread, message: "second turn", delivery: "follow_up" }));
      if (!waitForExitFirst) {
        expect(await waitForFile(result1Path, WAIT_MS)).toBe(true);
        writeFileSync(hold, "");
      }
      const after = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));
      expect(after.turn?.status).toBe("success");
      const deadlineGone = Date.now() + WAIT_MS;
      while (Date.now() < deadlineGone && isAlive(agentPid)) await Bun.sleep(20);
      expect(isAlive(agentPid)).toBe(false);

      const result = await Bun.file(result1Path).json();
      const events: Record<string, unknown>[] = [];
      for await (const ev of client.events({
        thread,
        replay: true,
        until_idle: true,
        vocabulary: 2,
      })) {
        if (isRecord(ev) && ev["kind"] === "notice" && ev["turn_id"] === "t0001") {
          events.push({ ...ev });
        }
      }
      const statusCalls = parseFacts(
        await Bun.file(join(localRig.base, "facts.ndjson")).text(),
      ).filter((fact) => fact.kind === "stdin" && fact.text.includes('"session/status"'));
      return {
        status: result.status,
        harness_status: result.harness_status,
        hasAnswer: String(result.response).includes("acp: hello recovery"),
        hasWarningNotice: events.some(
          (ev) => ev["severity"] === "warning" && String(ev["title"]).includes("session/status"),
        ),
        askedStatus: statusCalls.length >= 1,
      };
    } finally {
      await quietAll(client);
      localRig.dispose();
    }
  };

  const exitedFirst = await runScenario(true);
  const aliveAtTakeover = await runScenario(false);
  expect(exitedFirst).toEqual({
    status: "success",
    harness_status: "end_turn",
    hasAnswer: true,
    hasWarningNotice: true,
    askedStatus: true,
  });
  expect(aliveAtTakeover).toEqual(exitedFirst);
}, 60_000);

test("an idle state's error reaches its event as the agent sent it", () => {
  const error = { code: -32000, message: "no", data: { someKey: 1 } };
  expect(
    foldUpdateV2({ sessionUpdate: "state_update", state: "idle", error }, newFold("t")),
  ).toMatchObject({
    error: { code: -32000, message: "no", data: { someKey: 1 } },
  });
});

// A recovery that is itself cut: the record holds the dead runner's frames, then a second and a
// third agent's initialize reply and resume snapshot. Only the frames before the first recovering
// agent's initialize reply are the dead runner's.
test("a cut recovery's snapshot ends nothing either", async () => {
  const initialized = { jsonrpc: "2.0", id: "i", result: { protocolVersion: 2, capabilities: {} } };
  const twice = recorded([
    initialized,
    { jsonrpc: "2.0", id: "x", result: { messageId: "m2" } },
    running,
    said,
    initialized,
    idle(),
    initialized,
    idle(),
  ]);
  const silent = { ...session, granted: {} };
  expect(await recoverTurn(turn, twice, statusOf(undefined).ask, silent)).toBeUndefined();
});

// R03: an extension block (ACP reserves types beginning with `_` for them) reaches a v2 agent as the
// caller wrote it; v1's content union is closed, so only v2 lists `other`.
const widget = { type: "_x_widget", some_key: { inner_key: 1 }, _meta: { a_b: 2 } };

test("a v2 prompt carries an extension block whole, its names unchanged", () => {
  const steer = acpWire("v2", {}, launch).steer?.(
    { id: "s", text: "", content: [widget] },
    begun(),
  );
  expect(steer?.send["params"]).toMatchObject({ prompt: [widget] });
});

test("acp-v2 takes an extension block, acp-v1 does not; a named or future type keeps its gate", () => {
  const plain = { fap: 1, id: "plain", label: "Plain", wire: "acp", command: ["agent"] } as const;
  const ceiling = acpDriver(plain, kit).capabilities;
  const v2 = grantedCapabilities(ceiling, {}, true, "v2");
  const v1 = grantedCapabilities(ceiling, {}, false, "v1");
  expect(v2.content).toEqual(["other"]);
  expect(v1.content).toEqual([]);
  const driver = (capabilities: Capabilities) => ({ id: "acp", capabilities });
  const take = (capabilities: Capabilities, type: string) => () =>
    requireCapability(driver(capabilities), { kind: "content", type });
  expect(take(v2, "_x_widget")).not.toThrow();
  expect(take(v2, "image")).toThrow();
  // A type without `_` is ACP's own, named or still to come: no grant can be read for it.
  expect(take(v2, "x_widget")).toThrow();
  expect(take(v1, "_x_widget")).toThrow();
  expect(ceiling.content).toContain("other");
  expect(acpDriver(plain, kit).surfaces?.[0]?.capabilities.content).not.toContain("other");
});

test("an agent's invalid params to a prompt with an extension block names the block's type", async () => {
  const extended = { ...begun(), extensions: ["_x_widget"] };
  const refused = { jsonrpc: "2.0", id: "p1", error: { code: -32602, message: "refused" } };
  expect((await finishTurn(play([refused], extended))).error).toBe(
    "refused (the prompt held extension blocks of type _x_widget, which the agent may not take)",
  );
  expect((await finishTurn(play([refused]))).error).toBe("refused");
});

// Which frames of the record are the dead runner's must not hang on where its own initialize
// reply landed: a line before it (or none of it copied) moves the first frame. Only an
// initialize reply after the prompt's acceptance can be a recovering runner's.
test("a line before the dead runner's own initialize reply does not hide its accepted turn", async () => {
  const initialized = { jsonrpc: "2.0", id: "i", result: { protocolVersion: 2, capabilities: {} } };
  const record = recorded([
    {
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s1", update: { sessionUpdate: "notice", title: "hi" } },
    },
    initialized,
    { jsonrpc: "2.0", id: "x", result: { messageId: "m2" } },
    running,
    said,
    initialized,
    idle(),
  ]);
  const notices: unknown[] = [];
  const agent = statusOf(idleSnapshot);
  expect(
    await recoverTurn(turn, record, agent.ask, session, (event) => notices.push(event)),
  ).toMatchObject({
    kind: "finished",
    outcome: { status: "success", harness_status: "end_turn", response: "done" },
  });
  expect(agent.asked).toEqual(["session/status"]);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({
    type: "vocabulary",
    event: { kind: "notice", severity: "warning" },
  });
});
