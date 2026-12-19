import { expect, test } from "bun:test";
import { isRecord } from "../../../src/core/disk/files.ts";
import { Refusal, type Result } from "../../../src/core/primitives/result.ts";
import { outcomeOf } from "../../../src/device/omo-outcome.ts";
import { answerCall } from "../../../src/link/answer.ts";
import { hostFrame, type Request } from "../../../src/link/frames.ts";
import type { Answer } from "../../../src/link/serve.ts";
import { callerFrames, callOf, type Fault, type PipePair } from "../fault-pipe.ts";
import { answer, framesOn } from "./by-hand.ts";
import { helloBody, PIPE_LINKS, type Kit } from "./kit.ts";

// L08 to L13: how far a failed call got, and what is done with it.

export const SEND = { thread: "0f4c9a52-8d3b-4e7a-9c1d-2b6e8f0a1c3d", message: "once" };

const refusalOf = (result: Result<object>): Refusal => {
  if (result.kind !== "error") throw new Error(`expected a refusal, got ${JSON.stringify(result)}`);
  return new Refusal(result.error.code, result.error.message, result.error);
};

export const failure = (result: Result<object>) => {
  const { details } = refusalOf(result).body;
  const link = isRecord(details?.["link"]) ? details["link"] : {};
  return { reason: details?.["reason"], phase: link["phase"] };
};

// How many call frames of `op` each pipe the route opened carried.
export const sentOn = (pairs: readonly PipePair[], op: string) =>
  pairs.map((pair) => pair.sent().filter(callOf(op)).length);

// The reply to a call, which a hello's reply never is: it carries the op's `kind`.
const callReply = (line: string): boolean => {
  const frame = hostFrame(line);
  return frame !== undefined && "result" in frame && "kind" in frame.result;
};

// A host that tells the test each request it reads and answers none itself but, when `greets`,
// the hello.
const holding =
  (seen: (frame: Request) => void, greets = true) =>
  async (pair: PipePair) => {
    for await (const frame of framesOn(pair.far)) {
      if (!("id" in frame)) continue;
      seen(frame);
      if (greets && frame.method === "hello")
        await answer(pair.far, { id: frame.id, result: helloBody() });
    }
  };

export const failureClauses = (kit: () => Kit) => {
  const firstPipe = (fault: Fault) => (open: number) => (open === 0 ? { faults: [fault] } : {});

  test("L08 [pipe] a pipe that ends before the request line is written: not_reached, not_delivered, nothing sent", async () => {
    const route = kit().piped({ pair: firstPipe({ at: "before", when: callOf("thread_send") }) });

    const answered = await route.link.call("thread_send", SEND, { byId: true });

    expect({
      ...failure(answered),
      outcome: outcomeOf("send", refusalOf(answered)),
      sent: sentOn(route.opened, "thread_send"),
    }).toEqual({ reason: undefined, phase: "not_reached", outcome: "not_delivered", sent: [0] });
  });

  test("L08 [pipe] a read whose pipe ends before its request line is written: not_reached, and nothing sent", async () => {
    const route = kit().piped({ pair: firstPipe({ at: "before", when: callOf("thread_read") }) });

    const answered = await route.link.call("thread_read", { thread: SEND.thread }, { byId: true });

    expect({ ...failure(answered), sent: sentOn(route.opened, "thread_read") }).toEqual({
      reason: undefined,
      phase: "not_reached",
      sent: [0],
    });
  });

  test("L09 [pipe] a write cut after its request line: delivery_unknown, sent once", async () => {
    const route = kit().piped({ pair: firstPipe({ at: "after", when: callOf("thread_send") }) });

    const answered = await route.link.call("thread_send", SEND, { byId: true });

    expect({ ...failure(answered), sent: sentOn(route.opened, "thread_send") }).toEqual({
      reason: "delivery_unknown",
      phase: "unanswered",
      sent: [1],
    });
  });

  test("L10 [pipe] a read cut after its request line is sent once more on a fresh pipe, and answered", async () => {
    const route = kit().piped({ pair: firstPipe({ at: "after", when: callOf("thread_list") }) });

    const answered = await route.link.call("thread_list", { all_scope: true });

    expect({ kind: answered.kind, sent: sentOn(route.opened, "thread_list") }).toEqual({
      kind: "ok",
      sent: [1, 1],
    });
  });

  test("L11 [pipe] a reply cut in the middle of its line leaves a write unknown", async () => {
    const keep = (bytes: number) => Math.floor(bytes / 2);
    const route = kit().piped({ pair: firstPipe({ at: "inside", when: callReply, keep }) });

    const answered = await route.link.call("thread_send", SEND, { byId: true });

    expect({ ...failure(answered), sent: sentOn(route.opened, "thread_send") }).toEqual({
      reason: "delivery_unknown",
      phase: "unanswered",
      sent: [1],
    });
  });

  test("L11 [pipe] a reply cut inside a character of more than one byte is never parsed: the read is sent again and answered whole", async () => {
    const said = "naïve ✓";
    const saying: Answer = async (op, ...rest) =>
      op === "thread_list" ? { kind: "ok", said } : answerCall(op, ...rest);
    // The reply keeps the first byte of its first character of more than one byte, and no more.
    let keep = 0;
    const insideCharacter = (line: string): boolean => {
      if (!callReply(line)) return false;
      keep = new TextEncoder().encode(line).findIndex((byte) => byte >= 0x80) + 1;
      return keep > 0;
    };
    const route = kit().piped({
      answer: saying,
      pair: firstPipe({ at: "inside", when: insideCharacter, keep: () => keep }),
    });

    const answered = await route.link.call("thread_list", { all_scope: true });

    expect({ answered, sent: sentOn(route.opened, "thread_list") }).toEqual({
      answered: { kind: "ok", said, device: "piped" },
      sent: [1, 1],
    });
  });

  test("L11 [pipe] a reply cut just before its newline is never parsed: the read is sent again", async () => {
    const keep = (bytes: number) => bytes - 1;
    const route = kit().piped({ pair: firstPipe({ at: "inside", when: callReply, keep }) });

    const answered = await route.link.call("thread_list", { all_scope: true });

    expect({ kind: answered.kind, sent: sentOn(route.opened, "thread_list") }).toEqual({
      kind: "ok",
      sent: [1, 1],
    });
  });

  for (const via of PIPE_LINKS)
    test(`L12 [${via}] abort before the write sends nothing; after it, one cancel, aborted, and the late reply dropped`, async () => {
      const [held, later] = [Promise.withResolvers<number>(), Promise.withResolvers<number>()];
      let calls = 0;
      const route = kit().over(via, {
        host: holding((frame) => {
          if (frame.method !== "call") return;
          calls += 1;
          (calls === 1 ? held : later).resolve(frame.id);
        }),
      });
      const stopped = new AbortController();
      stopped.abort();
      const before = await route.link.call("thread_list", {}, { signal: stopped.signal });
      const opened = route.opened.length;
      const stopping = new AbortController();
      const pending = route.link.call("thread_list", {}, { signal: stopping.signal });
      const id = await held.promise;
      stopping.abort();
      const after = await pending;
      const [pair] = route.opened;
      if (pair === undefined) throw new Error("no pipe was opened");
      await answer(pair.far, { id, result: { kind: "ok", late: true } });
      const asked = route.link.call("thread_list", {});
      await answer(pair.far, { id: await later.promise, result: { kind: "ok", own: true } });
      const cancels = callerFrames(pair.sent()).flatMap((frame) =>
        "id" in frame || frame.method !== "cancel" ? [] : [frame.params.id],
      );

      expect({
        before: failure(before),
        opened,
        after: failure(after),
        cancels,
        next: await asked,
      }).toEqual({
        before: { reason: "aborted", phase: "not_reached" },
        opened: 0,
        after: { reason: "aborted", phase: "unanswered" },
        cancels: [id],
        next: { kind: "ok", own: true, device: "piped" },
      });
    });

  for (const via of PIPE_LINKS)
    test(`L13 [${via}] past a call's deadline the call is unanswered; past hello's it is not_reached`, async () => {
      const clock = kit().clock;
      const waitingFor = (method: Request["method"]) => {
        const seen = Promise.withResolvers<void>();
        const read = (frame: Request): void => {
          if (frame.method === method) seen.resolve();
        };
        const route = kit().over(via, { host: holding(read, method !== "hello") });
        return { route, seen: seen.promise };
      };
      const settledAt = async (pending: Promise<Result<object>>, deadline: number) => {
        let settled = false;
        void pending.then(() => (settled = true));
        await clock.approach(deadline - 1);
        const early = settled;
        await clock.advance(1);
        return { early, ...failure(await pending) };
      };
      const call = waitingFor("call");
      const sending = call.route.link.call("thread_send", SEND, { byId: true });
      await call.seen;
      const called = await settledAt(sending, 120_000);
      const hello = waitingFor("hello");
      const opening = hello.route.link.call("thread_list", {});
      await hello.seen;
      const greeted = await settledAt(opening, 30_000);

      expect({ call: called, hello: greeted }).toEqual({
        call: { early: false, reason: "delivery_unknown", phase: "unanswered" },
        hello: { early: false, reason: "hello_failed", phase: "not_reached" },
      });
    });
};
