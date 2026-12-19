import { expect, test } from "bun:test";
import { requestPolicy } from "../src/core/requests/requests.ts";
import type { HarnessEvent, ThreadContext, TurnInput } from "../src/driver-kit/contract.ts";
import { contextFirst } from "../src/driver-kit/context-first.ts";
import { rpcDriver } from "../src/driver-kit/rpc.ts";
import type { Frame, Peer, PeerIo, RpcSpec } from "../src/driver-kit/specs.ts";
import { controlQueue } from "./support/control-queue.ts";
import { ioFor, manualClock, scriptedChild } from "./support/scripted-rpc.ts";

// The kit's peer hook (plan seam S4): one peer per child, made before the ready probe, that
// answers the harness's requests asynchronously, raises them as request events through the turn,
// reads the turn's controls, is handed to `opened`, and is closed on every exit path.

const THREAD: ThreadContext = {
  thread: "th-peer",
  binary: "harness",
  cwd: "/work",
  model: "m1",
  preset: "read-only",
  add_dirs: [],
  extra_args: [],
  env: {},
  hide: [],
};

const turn = (turn_id: string): TurnInput => ({ turn_id, message: "go", model: "m1" });

type State = { readonly answer: string; readonly done: boolean };

// A harness that, asked to start, first asks its client one question and starts once answered,
// and that in each turn asks one more question and ends the turn with the answer it got.
const harness = (frame: Frame, out: (frame: Frame) => void): void => {
  if (frame["type"] === "hello") out({ type: "ask", id: "start", kind: "command" });
  if (frame["type"] === "start_asked") out({ type: "ready" });
  if (frame["type"] === "prompt") out({ type: "ask", id: `in-${String(frame["id"])}` });
  if (frame["type"] === "asked") out({ type: "done", answer: frame["answer"] });
};

const OPTIONS = [
  { option_id: "yes", name: "Allow", option_kind: "allow_once" },
  { option_id: "no", name: "Decline", option_kind: "reject_once" },
];

type Seen = { made: number; closed: number; opened?: Peer | undefined; io?: PeerIo };

const spec = (seen: Seen): RpcSpec<State> => ({
  id: "peer",
  contract_version: 1,
  label: "Peer",
  capabilities: {
    steer: false,
    resume: false,
    fork: false,
    structured_output: "prompted",
    usage: "none",
    presets: ["read-only"],
    reasoning: [],
    handover: "index",
    models: "free",
    placement: "local",
  },
  locate: () => "harness",
  command: () => ({ argv: [], env: {} }),
  ready: () => ({ probe: { type: "hello" }, read: (frame) => frame["type"] === "ready" }),
  peer: (io) => {
    seen.made += 1;
    seen.io = io;
    const peer: Peer = {
      serve: (frame) => {
        if (frame["type"] !== "ask") return undefined;
        const fallback = { preset: io.thread.preset, answer: { option_id: "no" } };
        return io
          .raise({
            request_kind: "permission",
            approval_kind: "command",
            title: String(frame["id"]),
            options: OPTIONS,
            ...requestPolicy(frame["id"] === "start" ? "preset" : "wait", fallback),
          })
          .then((resolved) => ({
            type: frame["id"] === "start" ? "start_asked" : "asked",
            id: frame["id"],
            answer: resolved.outcome,
          }));
      },
      close: () => {
        seen.closed += 1;
        return Promise.resolve();
      },
    };
    return peer;
  },
  opened: (_ask, _thread, _notify, peer) => {
    seen.opened = peer;
    return Promise.resolve(undefined);
  },
  init: () => ({ answer: "", done: false }),
  session: () => undefined,
  prompt: (_turn, id) => ({ send: { type: "prompt", id } }),
  abort: () => undefined,
  reduce: (state, frame) =>
    frame["type"] === "done" ? [{ answer: String(frame["answer"]), done: true }, []] : [state, []],
  settled: (_state, frame) => frame["type"] === "done",
  finish: (state) => Promise.resolve({ status: "success", response: state.answer }),
});

// Events as the turn emits them, with a wait for the first that `wanted` picks.
const recorder = () => {
  const events: HarnessEvent[] = [];
  const waits: {
    readonly wanted: (event: HarnessEvent) => boolean;
    readonly found: (event: HarnessEvent) => void;
  }[] = [];
  const push = events.push.bind(events);
  events.push = (...added) => {
    for (const event of added)
      for (const wait of waits.filter((each) => each.wanted(event))) wait.found(event);
    return push(...added);
  };
  const until = (wanted: (event: HarnessEvent) => boolean): Promise<HarnessEvent> => {
    const { promise, resolve } = Promise.withResolvers<HarnessEvent>();
    waits.push({ wanted, found: resolve });
    return promise;
  };
  return { events, until };
};

const kinds = (events: readonly HarnessEvent[]) =>
  events.map((event) => (event.type === "vocabulary" ? event.event.kind : event.type));

test("the peer answers a request the harness makes while starting, before the ready probe is read", async () => {
  const seen: Seen = { made: 0, closed: 0 };
  const child = scriptedChild(harness);
  const conversation = rpcDriver(spec(seen), manualClock().clock).open(THREAD);
  const { events, until } = recorder();
  const controls = controlQueue();
  const asked = until(
    (event) =>
      event.type === "vocabulary" &&
      event.event.kind === "request" &&
      event.event.title !== "start",
  );
  const running = conversation.run(turn("t1"), ioFor(child.handle, events, controls.items));
  const requested = await asked;
  expect(seen.made).toBe(1);
  expect(seen.opened).toBeDefined();
  expect(child.sent.find((frame) => frame["id"] === "start")).toEqual({
    type: "start_asked",
    id: "start",
    answer: "auto",
  });
  const request_id =
    requested?.type === "vocabulary" && requested.event.kind === "request"
      ? requested.event.request_id
      : "";
  const answered = await controls.post({
    kind: "answer",
    request_id,
    option_id: "yes",
    by: { actor: "user" },
  });
  expect(answered).toEqual({ ok: true, result: { outcome: "answered" } });
  expect(await running).toEqual({ status: "success", response: "answered" });
  expect(kinds(events)).toEqual(["request", "request_resolved", "request", "request_resolved"]);
  await conversation.close();
  expect(seen.closed).toBe(1);
});

test("a request still pending when the turn ends is cancelled, and the harness is told", async () => {
  const seen: Seen = { made: 0, closed: 0 };
  const child = scriptedChild(harness);
  const conversation = rpcDriver(
    { ...spec(seen), settled: (_state, frame) => frame["type"] === "ask" },
    manualClock().clock,
  ).open(THREAD);
  const events: HarnessEvent[] = [];
  const told = child.wrote("asked");
  const started = child.wrote("prompt");
  await conversation.run(turn("t1"), ioFor(child.handle, events, controlQueue().items));
  await started;
  await told;
  expect(child.sent.at(-1)).toEqual({
    type: "asked",
    id: expect.stringMatching(/^in-/),
    answer: "cancelled",
  });
  expect(kinds(events).slice(-2)).toEqual(["request", "request_resolved"]);
  await conversation.close();
  expect(seen.closed).toBe(1);
});

test("a control that is no answer reaches the peer's own control stream", async () => {
  const seen: Seen = { made: 0, closed: 0 };
  const child = scriptedChild(harness);
  const conversation = rpcDriver(spec(seen), manualClock().clock).open(THREAD);
  const controls = controlQueue();
  void conversation.run(turn("t1"), ioFor(child.handle, [], controls.items));
  await child.wrote("prompt");
  void controls.post({ kind: "cancel_entity", entity: "tool_call", entity_id: "call-1" });
  const iterator = seen.io?.controls[Symbol.asyncIterator]();
  const next = await iterator?.next();
  expect(next?.value).toMatchObject({ kind: "cancel_entity", entity_id: "call-1" });
  await conversation.close();
  expect(seen.closed).toBe(1);
});

test("a request the peer raises between turns is cancelled at once", async () => {
  const seen: Seen = { made: 0, closed: 0 };
  const child = scriptedChild(harness);
  const conversation = rpcDriver(spec(seen), manualClock().clock).open(THREAD);
  const controls = controlQueue();
  const prompted = child.wrote("prompt");
  const running = conversation.run(turn("t1"), ioFor(child.handle, [], controls.items));
  await prompted;
  child.out({ type: "done", answer: "early" });
  expect(await running).toEqual({ status: "success", response: "early" });
  const between = await seen.io?.raise({ request_kind: "question", title: "idle?", answer_ms: 0 });
  expect(between).toEqual({ outcome: "cancelled" });
  await conversation.close();
});

test("a peer whose serve throws ends its child with a notice, and the turn ends", async () => {
  const seen: Seen = { made: 0, closed: 0 };
  const child = scriptedChild(harness);
  const base = spec(seen);
  const conversation = rpcDriver(
    {
      ...base,
      peer: (io) => {
        const peer = base.peer?.(io);
        return {
          serve: (frame) => {
            if (frame["type"] === "ask" && frame["id"] !== "start") throw new Error("boom");
            return peer?.serve(frame);
          },
          close: () => peer?.close() ?? Promise.resolve(),
        };
      },
    },
    manualClock().clock,
  ).open(THREAD);
  const events: HarnessEvent[] = [];
  const outcome = await conversation.run(
    turn("t1"),
    ioFor(child.handle, events, controlQueue().items),
  );
  expect(outcome.status).toBe("error");
  expect(events).toContainEqual({ type: "notice", text: "the harness's request failed: boom" });
  await conversation.close();
  expect(seen.closed).toBe(1);
});

test("a peer whose close rejects is said as a notice, never left unhandled", async () => {
  const seen: Seen = { made: 0, closed: 0 };
  const child = scriptedChild(harness);
  const base = spec(seen);
  const conversation = rpcDriver(
    {
      ...base,
      peer: (io) => {
        const peer = base.peer?.(io);
        return {
          serve: (frame) => peer?.serve(frame),
          close: () => Promise.reject(new Error("stuck")),
        };
      },
    },
    manualClock().clock,
  ).open(THREAD);
  const events: HarnessEvent[] = [];
  const prompted = child.wrote("prompt");
  const running = conversation.run(turn("t1"), ioFor(child.handle, events, controlQueue().items));
  await prompted;
  child.out({ type: "done", answer: "early" });
  await running;
  await conversation.close();
  const second: HarnessEvent[] = [];
  const next = scriptedChild(harness);
  const started = next.wrote("prompt");
  void conversation.run(turn("t2"), ioFor(next.handle, second, controlQueue().items));
  await started;
  expect(second).toContainEqual({
    type: "notice",
    text: "the harness's peer did not close cleanly: stuck",
  });
  await conversation.close();
});

test("a child that dies closes its peer, and the next child gets a new one", async () => {
  const seen: Seen = { made: 0, closed: 0 };
  const first = scriptedChild(harness);
  const conversation = rpcDriver(spec(seen), manualClock().clock).open(THREAD);
  const running = conversation.run(turn("t1"), ioFor(first.handle, [], controlQueue().items));
  await first.wrote("prompt");
  first.handle.stdin?.end();
  await running;
  expect(seen.closed).toBe(1);
  const second = scriptedChild(harness);
  void conversation.run(turn("t2"), ioFor(second.handle, [], controlQueue().items));
  await second.wrote("prompt");
  expect(seen.made).toBe(2);
  await conversation.close();
  expect(seen.closed).toBe(2);
});

for (const when of ["before launch", "while silent", "with ready"] as const) {
  test(`an interrupt ${when} cannot strand a starting child or open its session`, async () => {
    const seen: Seen = { made: 0, closed: 0 };
    const child = scriptedChild(() => {});
    const driver = rpcDriver(
      {
        ...spec(seen),
        prompt: (input, id) => ({ send: { type: "prompt", id, text: input.message } }),
      },
      manualClock().clock,
    );
    const conversation = contextFirst(driver.open)({ ...THREAD, context: "parent" });
    const cut = new AbortController();
    const hello = child.wrote("hello");
    if (when === "before launch") cut.abort();
    const running = conversation.run(turn("t1"), {
      ...ioFor(child.handle, []),
      interrupted: cut.signal,
    });
    try {
      if (when !== "before launch") {
        await hello;
        if (when === "with ready") child.out({ type: "ready" });
        cut.abort();
      }
      const outcome = await Promise.race([
        running,
        new Promise<"still waiting">((resolve) => setImmediate(() => resolve("still waiting"))),
      ]);
      expect(outcome).toMatchObject({ status: "interrupted", undispatched: true });
      expect(seen.opened).toBeUndefined();
      expect(seen.made).toBe(when === "before launch" ? 0 : 1);
      expect(seen.closed).toBe(seen.made);
      expect(child.sent.map((frame) => frame["type"])).toEqual(
        when === "before launch" ? [] : ["hello"],
      );
      const next = scriptedChild((frame, out) => {
        if (frame["type"] === "hello") out({ type: "ready" });
        if (frame["type"] === "prompt") out({ type: "done", answer: frame["text"] });
      });
      expect(await conversation.run(turn("t2"), ioFor(next.handle, []))).toMatchObject({
        status: "success",
        response: "parent\n\ngo",
      });
    } finally {
      child.handle.stdin?.end();
      await running;
      await conversation.close();
    }
  });
}

test("a failed child drain retires the peer before the next turn", async () => {
  const seen: Seen = { made: 0, closed: 0 };
  const child = scriptedChild(() => {});
  const failure = new Error("output sink failed");
  const handle = {
    ...child.handle,
    exited: child.handle.exited.then(() => {
      throw failure;
    }),
  };
  const conversation = rpcDriver(
    { ...spec(seen), answer: () => undefined },
    manualClock().clock,
  ).open(THREAD);
  const hello = child.wrote("hello");
  const running = conversation.run(turn("t1"), ioFor(handle, []));
  await hello;
  child.handle.stdin?.end();
  const [result] = await Promise.allSettled([running]);
  expect(result.status === "rejected" && result.reason === failure).toBe(true);
  expect(seen.io?.ended.aborted).toBe(true);
  expect(seen.closed).toBe(1);
  const next = scriptedChild((frame, out) => {
    if (frame["type"] === "hello") out({ type: "ready" });
    if (frame["type"] === "prompt") out({ type: "done", answer: "ok" });
  });
  try {
    expect(await conversation.run(turn("t2"), ioFor(next.handle, []))).toMatchObject({
      status: "success",
    });
  } finally {
    await conversation.close();
  }
  expect(seen.made).toBe(2);
  expect(seen.closed).toBe(2);
});
