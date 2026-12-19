import { expect, test } from "bun:test";
import { join } from "node:path";
import { ThreadId } from "../../../src/core/primitives/ids.ts";
import { Refusal, type Result } from "../../../src/core/primitives/result.ts";
import { threadPath } from "../../../src/core/thread-store/store.ts";
import { answerCall } from "../../../src/link/answer.ts";
import { serveLink, type Answer } from "../../../src/link/serve.ts";
import { callerFrames, callOf, hostFrames, type PipePair } from "../fault-pipe.ts";
import { failure, SEND, sentOn } from "./failures.ts";
import type { Kit } from "./kit.ts";

// L26 to L31: what one call's failure, one call's deadline and a host's goodbye leave of the pipe
// every caller of a device shares. A call or a subscription that fails on its own fails alone; a
// deadline ends the pipe only when the pipe carried nothing back since the request went out; and a
// host idle a minute says goodbye, so no request is lost to its leaving.

const RENAME = { thread: "0f4c9a52-8d3b-4e7a-9c1d-2b6e8f0a1c3d", name: "renamed" };

// A thread record no reader can parse: whatever reads the host's threads fails on it with an error
// of its own (CorruptStateError), never a refusal. What it answers puts the record back.
const corrupt = async (stateDir: string, thread: string): Promise<() => Promise<number>> => {
  const file = Bun.file(join(threadPath(stateDir, ThreadId(thread)), "thread.json"));
  const kept = await file.text();
  await Bun.write(file, "{}");
  return () => Bun.write(file, kept);
};

// The host's answer.ts, but a rename waits for `gate`, is counted, and answers ok.
const renames = (gate: Promise<void> = Promise.resolve()) => {
  let count = 0;
  const answer: Answer = async (op, ...rest) => {
    if (op !== "thread_rename") return answerCall(op, ...rest);
    count += 1;
    await gate;
    return { kind: "ok", renamed: true };
  };
  return { answer, count: () => count };
};

const refused = (result: Result<object>) => {
  if (result.kind !== "error") return result.kind;
  const { code, details } = result.error;
  const output = details?.["output"];
  return {
    code,
    link: details?.["link"],
    own: typeof output === "string" && output.includes("is not a thread record"),
  };
};

const methodsOn = (pair: PipePair | undefined): string[] =>
  callerFrames(pair?.sent() ?? []).map((frame) => frame.method);

const cancelsOn = (pair: PipePair | undefined): number[] =>
  callerFrames(pair?.sent() ?? []).flatMap((frame) =>
    !("id" in frame) && frame.method === "cancel" ? [frame.params.id] : [],
  );

const callIds = (pair: PipePair | undefined, op: string): number[] =>
  callerFrames(pair?.sent() ?? []).flatMap((frame) =>
    "id" in frame && frame.method === "call" && frame.params.op === op ? [frame.id] : [],
  );

const errorReplies = (pair: PipePair | undefined): number =>
  hostFrames(pair?.replied() ?? []).filter((frame) => "error" in frame).length;

export const sharedPipeClauses = (kit: () => Kit) => {
  test("L26 [pipe] an op that fails on the host with an error of its own answers that call alone: the call beside it is answered, and the pipe keeps serving", async () => {
    const { farState, piped, stored } = kit();
    const thread = await stored(farState, 0);
    const restore = await corrupt(farState, thread);
    const gate = Promise.withResolvers<void>();
    const route = piped({ answer: renames(gate.promise).answer });
    const beside = route.link.call("thread_rename", RENAME, { byId: true });

    const read = await route.link.call("thread_read", { thread }, { byId: true });

    gate.resolve();
    const renamed = await beside;
    const after = await route.link.call("thread_rename", RENAME, { byId: true });
    await restore();
    expect({
      read: refused(read),
      renamed: renamed.kind,
      after: after.kind,
      opened: route.opened.length,
    }).toEqual({
      read: { code: "device_unavailable", link: undefined, own: true },
      renamed: "ok",
      after: "ok",
      opened: 1,
    });
  });

  test("L27 [pipe] a subscription that fails on the host with an error of its own ends with that error alone: the call beside it is answered, and the pipe keeps serving", async () => {
    const { farState, piped, stored } = kit();
    const thread = await stored(farState, 1);
    const restore = await corrupt(farState, thread);
    const gate = Promise.withResolvers<void>();
    const route = piped({ answer: renames(gate.promise).answer });
    const beside = route.link.call("thread_rename", RENAME, { byId: true });

    const followed = await Array.fromAsync(route.link.subscribe({ thread, all_scope: true })).then(
      () => "ended",
      (error: unknown) =>
        error instanceof Refusal ? refused({ kind: "error", error: error.body }) : error,
    );

    gate.resolve();
    const renamed = await beside;
    const after = await route.link.call("thread_rename", RENAME, { byId: true });
    await restore();
    expect({
      followed,
      renamed: renamed.kind,
      after: after.kind,
      opened: route.opened.length,
    }).toEqual({
      followed: { code: "device_unavailable", link: undefined, own: true },
      renamed: "ok",
      after: "ok",
      opened: 1,
    });
  });

  test("L28 [pipe] a call past its deadline while the pipe carries other replies times out alone: the call beside it is answered, and the pipe keeps serving", async () => {
    const { clock, piped } = kit();
    const stuck = Promise.withResolvers<object>();
    const asked = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const host = renames(gate.promise);
    const answer: Answer = (op, ...rest) => {
      if (op !== "thread_send") return host.answer(op, ...rest);
      asked.resolve();
      return stuck.promise;
    };
    const route = piped({ answer });
    const sending = route.link.call("thread_send", SEND, { byId: true });
    await asked.promise;
    await clock.approach(60_000);
    const listed = await route.link.call("thread_list", {});
    const beside = route.link.call("thread_rename", RENAME, { byId: true });

    await clock.advance(60_000);
    const sent = await sending;

    stuck.resolve({ kind: "ok" });
    gate.resolve();
    const renamed = await beside;
    const after = await route.link.call("thread_list", {});
    const [pair] = route.opened;
    expect({
      sent: failure(sent),
      listed: listed.kind,
      renamed: renamed.kind,
      after: after.kind,
      opened: route.opened.length,
      cancels: cancelsOn(pair),
    }).toEqual({
      sent: { reason: "delivery_unknown", phase: "unanswered" },
      listed: "ok",
      renamed: "ok",
      after: "ok",
      opened: 1,
      cancels: callIds(pair, "thread_send"),
    });
  });

  test("L29 [pipe] a call past its deadline on a pipe that carried nothing back since it went out ends that pipe at once: a read's one resend goes to a fresh pipe and is answered", async () => {
    const { clock, piped } = kit();
    const asked = Promise.withResolvers<void>();
    const stuck = Promise.withResolvers<object>();
    let opens = 0;
    const route = piped({
      host: (pair) => {
        opens += 1;
        const first = opens === 1;
        return serveLink(pair.far, clock.clock, (op, ...rest) => {
          if (!first || op !== "thread_list") return answerCall(op, ...rest);
          asked.resolve();
          return stuck.promise;
        });
      },
    });
    const reading = route.link.call("thread_list", { all_scope: true });
    await asked.promise;

    await clock.advance(120_000);

    const answered = await reading;
    stuck.resolve({ kind: "ok" });
    expect({ kind: answered.kind, sent: sentOn(route.opened, "thread_list") }).toEqual({
      kind: "ok",
      sent: [1, 1],
    });
  });

  test("L30 [pipe] a request the host reads after its goodbye is answered not dispatched: it goes once more on a fresh pipe and runs once, and the caller ends the old pipe", async () => {
    const { clock, piped } = kit();
    const host = renames();
    const served: Promise<void>[] = [];
    const route = piped({
      pair: (open) =>
        open === 0 ? { faults: [{ at: "held", when: callOf("thread_rename") }] } : {},
      host: (pair) => {
        const serving = serveLink(pair.far, clock.clock, host.answer);
        served.push(serving);
        return serving;
      },
    });
    await route.link.call("thread_list", {});
    const renaming = route.link.call("thread_rename", RENAME, { byId: true });
    await clock.advance(60_000);
    route.opened[0]?.release();

    const renamed = await renaming;

    await served[0];
    expect({
      renamed: renamed.kind,
      renames: host.count(),
      sent: sentOn(route.opened, "thread_rename"),
      first: methodsOn(route.opened[0]),
    }).toEqual({
      renamed: "ok",
      renames: 1,
      sent: [1, 1],
      first: ["hello", "call", "call", "close"],
    });
  });

  test("L31 [pipe] a pipe idle as long as a host waits before its goodbye takes no new request: the caller ends it, and the call goes to a fresh pipe", async () => {
    const { clock, piped } = kit();
    const served: Promise<void>[] = [];
    const route = piped({
      host: (pair) => {
        const serving = serveLink(pair.far, clock.clock);
        served.push(serving);
        return serving;
      },
    });
    await route.link.call("thread_list", {});
    await clock.advance(60_000);

    const listed = await route.link.call("thread_list", {});

    await served[0];
    const [first] = route.opened;
    expect({
      listed: listed.kind,
      sent: sentOn(route.opened, "thread_list"),
      first: methodsOn(first),
      declined: errorReplies(first),
    }).toEqual({ listed: "ok", sent: [1, 1], first: ["hello", "call", "close"], declined: 0 });
  });
};
