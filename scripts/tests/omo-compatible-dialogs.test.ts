import { expect, test } from "bun:test";
import type { HarnessEvent, ThreadContext } from "../src/driver-kit/contract.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { rpcDriver } from "../src/driver-kit/rpc.ts";
import type { Frame } from "../src/driver-kit/specs.ts";
import { driver } from "../src/drivers/omo-compatible.ts";
import { answerFrames, systemClock, type Clock } from "../src/driver-kit/rpc-answers.ts";
import type { RpcChild } from "../src/driver-kit/rpc-child.ts";
import { answerDialog } from "../src/driver-kit/omo-dialogs.ts";
import { ioFor, manualClock, scriptedChild } from "./support/scripted-rpc.ts";

const THREAD: ThreadContext = {
  thread: "th1",
  binary: "omo",
  cwd: "/tmp",
  model: "anthropic/m",
  preset: "auto",
  add_dirs: [],
  extra_args: [],
  env: {},
  hide: [],
};
const turn = (turn_id: string) => ({ turn_id, message: "go", model: "anthropic/m" });
const TRUST = { type: "extension_ui_request", method: "confirm", title: "Trust this folder?" };

const conversationOn = (clock: Clock) =>
  driver({ ...kit, rpcDriver: (spec) => rpcDriver(spec, clock) }).open(THREAD);

// A started engine: it reads every line and answers it the way omo does.
const readyEngine = (frame: Frame, out: (frame: Frame) => void): void => {
  const reply = (command: string, data: Frame) =>
    out({ id: frame["id"], type: "response", command, success: true, data });
  switch (frame["type"]) {
    case "get_state":
      reply("get_state", { sessionId: "s1" });
      break;
    case "prompt":
      reply("prompt", { disposition: "started", admission: { durableSessionId: "s1" } });
      out({ type: "agent_settled" });
      break;
    case "get_last_assistant_text":
      reply("get_last_assistant_text", { text: "done" });
      break;
    case "get_session_stats":
      reply("get_session_stats", {});
      break;
    case "extension_ui_response":
      reply("extension_ui_response", {});
      break;
  }
};

test.each([{}, { timeout: 0 }])(
  "a start that waits on an answer it reads only once started ends the turn in error naming the dialog (%o)",
  async (timer) => {
    const time = manualClock();
    // omo before it is ready: a session_start extension waits on a confirm, and no line is read.
    // omo starts no timer for a timeout of 0, so that dialog waits as long as one without.
    const child = scriptedChild(() => undefined);
    child.out({ ...TRUST, ...timer, id: "d1" });
    const events: HarnessEvent[] = [];

    const outcome = conversationOn(time.clock).run(turn("t1"), ioFor(child.handle, events));
    await time.slept;
    time.advance();

    expect(await outcome).toMatchObject({
      status: "error",
      error: expect.stringContaining("(declined question (auto): Trust this folder?)"),
    });
    expect(child.sent).toContainEqual({ type: "extension_ui_response", id: "d1", cancelled: true });
    expect(events).toEqual([
      { type: "notice", text: "declined question (auto): Trust this folder?" },
    ]);
    expect(await child.handle.exited).toEqual({ code: 0, signal: null });
  },
);

test("a dialog read after the child exited arms no start deadline", async () => {
  const sleeps: number[] = [];
  const counting: Clock = { sleep: async (ms) => void sleeps.push(ms) };
  const scripted = scriptedChild(() => undefined);
  const listeners = new Set<(frame: Frame) => void>();
  const child: RpcChild = {
    child: scripted.handle,
    launched: { model: "anthropic/m", reasoning: undefined },
    alive: () => false,
    listen: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send: () => false,
    expect: async () => undefined,
    stop: async () => undefined,
    flush: async () => undefined,
  };
  const told: HarnessEvent[] = [];
  answerFrames(
    (frame) => answerDialog(frame, "auto"),
    child,
    (event) => told.push(event),
    counting,
  );

  scripted.handle.stdin?.end();
  await scripted.handle.exited;
  for (const listener of listeners) listener({ ...TRUST, id: "late" });

  expect(sleeps).toEqual([]);
  expect(told).toEqual([{ type: "notice", text: "declined question (auto): Trust this folder?" }]);
});

test("the system clock's sleep on an aborted signal ends at once", async () => {
  const stopped = new AbortController();
  stopped.abort();

  expect(await systemClock.sleep(3_600_000, stopped.signal)).toBeUndefined();
});

test("a dialog answered between turns is said once, at the start of the next turn", async () => {
  const child = scriptedChild(readyEngine);
  const conversation = conversationOn(manualClock().clock);
  const first: HarnessEvent[] = [];
  const second: HarnessEvent[] = [];

  expect(await conversation.run(turn("t1"), ioFor(child.handle, first))).toMatchObject({
    status: "success",
  });
  const answered = child.wrote("extension_ui_response");
  child.out({ ...TRUST, id: "d2" });
  await answered;
  await conversation.run(turn("t2"), ioFor(child.handle, second));
  await conversation.close();

  const notices = (events: HarnessEvent[]) => events.filter((event) => event.type === "notice");
  expect(notices(first)).toEqual([]);
  expect(notices(second)).toEqual([
    { type: "notice", text: "declined question (auto): Trust this folder?" },
  ]);
});
