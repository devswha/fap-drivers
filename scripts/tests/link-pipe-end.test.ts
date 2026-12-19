import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSettings } from "../src/core/env-secrets/env.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { lineTo } from "../src/link/line.ts";
import { IDLE_MS, type Pipe } from "../src/link/pipe.ts";
import { serveLink } from "../src/link/serve.ts";
import { sessionOver } from "../src/link/session.ts";
import { pipePair } from "./support/fault-pipe.ts";
import { answer, framesOn } from "./support/link-kit/by-hand.ts";
import { helloBody } from "./support/link-kit/kit.ts";
import { settle, virtualClock } from "./support/virtual-clock.ts";

// How the pipe route ends a pipe when something fails: an open whose hello cannot be recorded
// ends its pipe before the failure goes on, and an end nobody waits on that fails itself (a
// process that cannot be signalled, a stdin that cannot be ended) is logged, never left as an
// unhandled rejection that ends the process.

let state = "";
let logged: ReturnType<typeof spyOn<Console, "error">>;
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "link-pipe-end-"));
  logged = spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  logged.mockRestore();
  rmSync(state, { recursive: true, force: true });
});

// A pipe whose close ends it and then fails, every time it is asked.
const failingClose = (pipe: Pipe) => {
  const failure = new Error("the pipe could not be ended");
  const close = (): Promise<void> =>
    pipe.close().then(() => {
      throw failure;
    });
  return { failure, pipe: { ...pipe, close } };
};

const loggedErrors = (): unknown[] =>
  logged.mock.calls.flat().filter((arg) => arg instanceof Error);

const asked = { method: "call", params: { op: "thread_list", params: {} } } as const;

test("an open whose hello cannot be recorded ends its pipe before its failure goes on", async () => {
  // A file where the link records' folder belongs: recording the hello fails with an error of its
  // own, not a refusal.
  writeFileSync(join(state, "links"), "");
  const settings = resolveSettings({ state_dir: state, home: state, env: {} });
  const pair = pipePair();
  void (async () => {
    for await (const frame of framesOn(pair.far))
      if ("id" in frame && frame.method === "hello")
        await answer(pair.far, { id: frame.id, result: helloBody() });
  })();
  const provider = { name: "fault", private: true, open: () => Promise.resolve(pair.near) };
  const line = lineTo(settings, "box", provider, virtualClock().clock);

  const failed = await line.session().then(
    () => undefined,
    (error: unknown) => error,
  );

  const ended = await pair.near.write("{}").then(
    () => false,
    () => true,
  );
  expect({ own: failed instanceof Error && !(failed instanceof Refusal), ended }).toEqual({
    own: true,
    ended: true,
  });
});

test("a session retired with nothing on it ends its pipe, and an end that fails is logged", async () => {
  const pair = pipePair();
  const { failure, pipe } = failingClose(pair.near);
  const session = sessionOver(pipe, virtualClock().clock);

  void session.retire();
  await session.gone;
  await settle();

  expect(loggedErrors()).toContain(failure);
});

test("a request past its deadline on a silent pipe ends that pipe, and an end that fails is logged", async () => {
  const pair = pipePair();
  const { failure, pipe } = failingClose(pair.near);
  const clock = virtualClock();
  const session = sessionOver(pipe, clock.clock);
  const sent = session.request(asked, 1_000);

  await clock.advance(1_000);
  await sent;
  await session.gone;
  await settle();

  expect(loggedErrors()).toContain(failure);
});

test("a pipe its far end ended is closed from this end too, and a close that fails is logged", async () => {
  const pair = pipePair();
  const { failure, pipe } = failingClose(pair.near);
  const session = sessionOver(pipe, virtualClock().clock);

  pair.cut();
  await session.gone;
  await settle();

  expect(loggedErrors()).toContain(failure);
});

test("a host idle before any hello ends its pipe, and an end that fails is logged", async () => {
  const pair = pipePair();
  const { failure, pipe } = failingClose(pair.far);
  const clock = virtualClock();
  const serving = serveLink(pipe, clock.clock).then(
    () => "served",
    (error: unknown) => error,
  );

  await clock.advance(IDLE_MS);
  await serving;
  await settle();

  expect(loggedErrors()).toContain(failure);
});

test("a reader that cannot start retires the pipe before its first request", async () => {
  const pair = pipePair();
  const failure = new Error("no reader");
  const lines: AsyncIterable<string> = {
    [Symbol.asyncIterator]() {
      throw failure;
    },
  };
  const session = sessionOver({ ...pair.near, lines }, virtualClock().clock);
  try {
    expect(session.takes()).toBe(false);
    expect(await session.request(asked, 1000)).toEqual({ kind: "lost", phase: "not_reached" });
    await session.gone;
    expect(session.cause()).toBe(failure.message);
    expect(pair.sent()).toEqual([]);
  } finally {
    pair.cut();
  }
});

for (const cleanup of ["throws", "needs close"]) {
  test(`reader return that ${cleanup} releases written calls and subscriptions`, async () => {
    const pair = pipePair();
    const failure = new Error("return failed");
    const returning = Promise.withResolvers<void>();
    let returned = false;
    async function* lines() {
      try {
        yield* pair.near.lines;
      } finally {
        returning.resolve();
        await (cleanup === "throws" ? Promise.reject(failure) : pair.near.ended);
        returned = true;
      }
    }
    const clock = virtualClock();
    const session = sessionOver({ ...pair.near, lines: lines() }, clock.clock);
    let losses = 0;
    const subscription = session.subscribe({ thread: "thread" }, 1, 1000, {
      event: () => undefined,
      end: () => undefined,
      lost: () => {
        losses += 1;
      },
    });
    try {
      await answer(pair.far, { id: subscription.sub, result: {} });
      expect((await subscription.sent).kind).toBe("reply");
      const sent = session.request(asked, 1000);
      await clock.approach(1);
      await pair.far.write("not a frame");
      await returning.promise;
      expect(session.takes()).toBe(false);
      expect(await sent).toEqual({ kind: "lost", phase: "unanswered" });
      await session.gone;
      expect(losses).toBe(1);
      if (cleanup === "throws") {
        await settle();
        expect(loggedErrors()).toContain(failure);
      } else expect(returned).toBe(true);
    } finally {
      pair.cut();
    }
  });
}
