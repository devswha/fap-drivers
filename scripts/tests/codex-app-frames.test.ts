import { expect, test } from "bun:test";
import { join } from "node:path";
import { isRecord } from "../src/core/disk/files.ts";
import type { HarnessEvent } from "../src/driver-kit/contract.ts";
import type { Frame } from "../src/driver-kit/specs.ts";
import { reduce, turnState, type CodexTurn } from "../src/drivers/codex-app/frames.ts";
import { listedTurn, outcome } from "../src/drivers/codex-app/outcome.ts";

const WIRE = join(import.meta.dir, "fixtures", "wire");

const wire = async (name: string): Promise<Frame[]> =>
  (await Bun.file(join(WIRE, `${name}.ndjson`)).text())
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
    .filter(isRecord);

const sentOf = (frame: Frame): Frame | undefined =>
  isRecord(frame["__sent"]) ? frame["__sent"] : undefined;

const paramsOf = (frame: Frame): Frame => (isRecord(frame["params"]) ? frame["params"] : {});

type Played = { readonly state: CodexTurn; readonly events: HarnessEvent[] };

// Each recorded turn/start, folded from its request through every frame the server wrote after
// it, as a runner listening to the whole connection sees them.
const turns = (frames: readonly Frame[]): Played[] =>
  frames.flatMap((frame, at) => {
    const sent = sentOf(frame);
    if (sent?.["method"] !== "turn/start") return [];
    let state = turnState(String(sent["id"]), String(paramsOf(sent)["threadId"]));
    const events: HarnessEvent[] = [];
    for (const later of frames.slice(at + 1)) {
      if (sentOf(later) !== undefined) continue;
      const [next, emitted] = reduce(state, later);
      state = next;
      events.push(...emitted);
      if (state.end !== undefined) break;
    }
    return [{ state, events }];
  });

const totalAfter = (frames: readonly Frame[], turn: string | undefined): number => {
  const updates = frames.filter(
    (frame) =>
      frame["method"] === "thread/tokenUsage/updated" && paramsOf(frame)["turnId"] === turn,
  );
  const usage = paramsOf(updates.at(-1) ?? {})["tokenUsage"];
  const total = isRecord(usage) && isRecord(usage["total"]) ? usage["total"]["totalTokens"] : 0;
  return typeof total === "number" ? total : 0;
};

test("the recorded session folds into five turns with the answers codex gave", async () => {
  const played = turns(await wire("codex-app-session"));

  expect(played.map(({ state }) => state.end)).toEqual([
    "completed",
    "completed",
    "completed",
    "interrupted",
    "completed",
  ]);
  expect(played.map(({ state }) => outcome(state, false).response)).toEqual([
    "PONG",
    "first\nSTEERED",
    '{"n":7}',
    "I’ll run `sleep 30` in the shell.\n",
    "PONG",
  ]);
});

test("a steered turn reports its shell call and answers with the steer applied", async () => {
  const [, steered] = turns(await wire("codex-app-session"));
  const tools = (steered?.events ?? []).filter((event) => event.type.startsWith("tool_"));

  expect(tools.map((event) => event.type)).toEqual(["tool_start", "tool_end"]);
  expect(tools[1]).toMatchObject({ type: "tool_end", output: "first\n", failed: false });
});

test("a turn's usage is the sum of its model calls, matching the thread total's growth", async () => {
  const frames = await wire("codex-app-session");
  const [first, steered] = turns(frames);
  const before = totalAfter(frames, first?.state.turn_id);
  const after = totalAfter(frames, steered?.state.turn_id);

  expect(first?.state.usage?.total_tokens).toBe(before);
  expect(steered?.state.usage?.total_tokens).toBe(after - before);
  expect(first?.events.filter((event) => event.type === "usage")).toHaveLength(1);
});

test("a schema turn parses its answer and an interrupted turn ends interrupted", async () => {
  const [, , schema, stopped] = turns(await wire("codex-app-session"));

  expect(schema && outcome(schema.state, true)).toMatchObject({
    status: "success",
    structured_output: { n: 7 },
  });
  expect(stopped && outcome(stopped.state, false).status).toBe("interrupted");
});

test("the fork's frames never reach a turn of the thread it was forked from", async () => {
  const frames = await wire("codex-app-session");
  const played = turns(frames);
  const source = played[0]?.state.thread_id;
  const fork = played[4]?.state;
  let state = turnState("none", source ?? "", "not-a-turn");
  for (const forked of frames.filter((frame) => paramsOf(frame)["threadId"] === fork?.thread_id)) {
    state = reduce(state, forked)[0];
  }

  expect(fork?.thread_id).not.toBe(source);
  expect(state).toEqual(turnState("none", source ?? "", "not-a-turn"));
});

test("a declined command shows as a failed tool and the turn still completes", async () => {
  const [declined] = turns(await wire("codex-app-approval"));
  const ended = (declined?.events ?? []).find((event) => event.type === "tool_end");

  expect(declined?.state.end).toBe("completed");
  expect(ended).toMatchObject({ failed: true });
});

test("a turn listed by thread/turns/list after a resume folds into its result", async () => {
  const frames = await wire("codex-app-resume");
  const listed = frames.find(
    (frame) => isRecord(frame["result"]) && "backwardsCursor" in frame["result"],
  );
  const result = isRecord(listed?.["result"]) ? listed["result"] : {};
  const [turn] = Array.isArray(result["data"]) ? result["data"].filter(isRecord) : [];
  const state = listedTurn("recover", "thread", turn ?? {});

  expect(outcome(state, false)).toMatchObject({ status: "success", response: "ONE" });
});

test("an error codex will not retry is the failed turn's error; a retried one is only a notice", () => {
  const thread = "t";
  const note = (willRetry: boolean, message: string): Frame => ({
    method: "error",
    params: { threadId: thread, turnId: "u", willRetry, error: { message } },
  });
  let state = turnState("r", thread, "u");
  const events: HarnessEvent[] = [];
  for (const frame of [
    note(true, "stream disconnected"),
    note(false, "quota exceeded"),
    {
      method: "turn/completed",
      params: { threadId: thread, turn: { id: "u", status: "failed", error: null } },
    },
  ]) {
    const [next, emitted] = reduce(state, frame);
    state = next;
    events.push(...emitted);
  }

  expect(outcome(state, false)).toMatchObject({ status: "error", error: "quota exceeded" });
  expect(state.errors).toEqual(["quota exceeded"]);
  expect(events.map((event) => event.type === "notice" && event.text)).toEqual([
    expect.stringContaining("stream disconnected"),
    expect.stringContaining("quota exceeded"),
  ]);
});

test("before codex answers our turn/start, another turn's frames on the thread are not ours", () => {
  const frame = (method: string, turnId: string, extra: Frame = {}): Frame => ({
    method,
    params: { threadId: "t", turnId, ...extra },
  });
  const done = (id: string): Frame => ({
    method: "turn/completed",
    params: { threadId: "t", turn: { id, status: "completed", items: [], error: null } },
  });
  const said = (id: string, text: string): Frame =>
    frame("item/completed", id, {
      item: { type: "agentMessage", id: `m-${id}`, text, phase: "final_answer" },
    });
  let state = turnState("7", "t");
  for (const early of [said("previous", "old"), done("previous"), said("ours", "new")]) {
    state = reduce(state, early)[0];
  }
  const waiting = state.end;
  state = reduce(state, { id: 7, result: { turn: { id: "ours" } } })[0];
  state = reduce(state, done("ours"))[0];

  expect(waiting).toBeUndefined();
  expect(outcome(state, false)).toMatchObject({ status: "success", response: "new" });
});

test("an item still running in a listed turn is counted when its own completion arrives", () => {
  const running = {
    id: "u",
    status: "inProgress",
    items: [{ type: "agentMessage", id: "m1", text: "", phase: "final_answer" }],
  };
  let state = listedTurn("recovered", "t", running);
  for (const frame of [
    {
      method: "item/completed",
      params: {
        threadId: "t",
        turnId: "u",
        item: { type: "agentMessage", id: "m1", text: "PONG", phase: "final_answer" },
      },
    },
    {
      method: "turn/completed",
      params: { threadId: "t", turn: { id: "u", status: "completed", items: [], error: null } },
    },
  ]) {
    state = reduce(state, frame)[0];
  }

  expect(outcome(state, false)).toMatchObject({ status: "success", response: "PONG" });
});

test("a message a listed running turn already holds, and one only the terminal frame lists, are its answer", () => {
  const listed = listedTurn("recovered", "t", {
    id: "u",
    status: "inProgress",
    items: [{ type: "agentMessage", id: "m1", text: "first part", phase: "commentary" }],
  });
  const finished = reduce(listed, {
    method: "turn/completed",
    params: {
      threadId: "t",
      turn: {
        id: "u",
        status: "completed",
        items: [{ type: "agentMessage", id: "m2", text: "PONG", phase: "final_answer" }],
        error: null,
      },
    },
  })[0];

  expect(outcome(finished, false)).toMatchObject({ status: "success", response: "PONG" });
  expect(finished.messages.map((message) => message.text)).toEqual(["first part", "PONG"]);
});

// One turn of thread "t", turn "u": the frames given, then its terminal frame with `items`.
const finishWith = (frames: readonly Frame[], items: readonly Frame[]) => {
  let state = turnState("r", "t", "u");
  for (const frame of [
    ...frames,
    {
      method: "turn/completed",
      params: { threadId: "t", turn: { id: "u", status: "completed", items, error: null } },
    },
  ]) {
    state = reduce(state, frame)[0];
  }
  return state;
};
const message = (id: string, text: string): Frame => ({
  type: "agentMessage",
  id,
  text,
  phase: "final_answer",
});
const seen = (item: Frame): Frame => ({
  method: "item/completed",
  params: { threadId: "t", turnId: "u", item },
});

test("a message the live frames missed takes its place in the terminal frame's order", () => {
  const state = finishWith(
    [seen(message("b", "actual last"))],
    [message("a", "older"), message("b", "actual last")],
  );

  expect(outcome(state, false).response).toBe("actual last");
  expect(state.messages.map((each) => each.text)).toEqual(["older", "actual last"]);
});

test("the terminal copy of a message already seen replaces its text", () => {
  const state = finishWith([seen(message("a", "draft"))], [message("a", "final")]);

  expect(outcome(state, false).response).toBe("final");
});

test("a message first completed empty is the answer once the terminal frame gives its text", () => {
  const state = finishWith([seen(message("a", ""))], [message("a", "PONG")]);

  expect(outcome(state, false).response).toBe("PONG");
});
