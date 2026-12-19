import { expect, test } from "bun:test";
import { isRecord } from "../../../src/core/files.ts";
import { waitForFile } from "../../../src/core/files.ts";
import { Refusal, type Result } from "../../../src/core/result.ts";
import { LOCAL } from "../../../src/device/reach.ts";
import { answerCall } from "../../../src/link/answer.ts";
import { linkTo, type Link } from "../../../src/link/link.ts";
import { serveLink, type Answer } from "../../../src/link/serve.ts";
import { WAIT_MS } from "../client.ts";
import { callerFrames, pipePair } from "../fault-pipe.ts";
import { handCaller } from "./by-hand.ts";
import { PIPE_LINKS, type Kit } from "./kit.ts";

// L23 to L25: the host's lifetime, a turn that outlives its pipe, and a link closed for good.

const HELLO = { method: "hello", params: { versions: [1] } } as const;
const LIST = { method: "call", params: { op: "thread_list", params: {} } } as const;
const MISSING = "0f4c9a52-8d3b-4e7a-9c1d-2b6e8f0a1c3d";

const reasonOf = (result: Result<object>): unknown =>
  result.kind === "error"
    ? new Refusal(result.error.code, result.error.message, result.error).body.details?.["reason"]
    : result.kind;

const thrownReason = (error: unknown): unknown =>
  error instanceof Refusal ? error.body.details?.["reason"] : error;

// What a link answers once it is closed: a call, its hello and a new subscription, by reason.
const afterClose = async (link: Link) => ({
  call: reasonOf(await link.call("thread_list", {})),
  hello: await link.hello().then(() => "answered", thrownReason),
  subscribe: await Array.fromAsync(link.subscribe({ thread: MISSING })).then(
    () => "ended",
    thrownReason,
  ),
});
const CLOSED = { call: "link_closed", hello: "link_closed", subscribe: "link_closed" };

export const serverClauses = (kit: () => Kit) => {
  test("L23 [pipe] the server stops dispatching at 60 000 idle ms and not at 59 999, ends 60 000 ms later, and stays while a quiet subscription is open", async () => {
    const { clock, farState, stored } = kit();
    let dispatched = 0;
    const counting: Answer = (op, ...rest) => {
      if (op !== "hello") dispatched += 1;
      return answerCall(op, ...rest);
    };
    const busy = pipePair();
    const answering = serveLink(busy.far, clock.clock, counting);
    const asker = handCaller(busy.near);
    await asker.request(HELLO);
    await clock.approach(59_999);
    const before = await asker.request(LIST);
    busy.cut();
    await answering;
    const idle = pipePair();
    let exited = false;
    const serving = serveLink(idle.far, clock.clock, counting).then(() => {
      exited = true;
    });
    const caller = handCaller(idle.near);
    await caller.request(HELLO);
    await clock.advance(60_000);
    const after = await caller.request(LIST);
    await clock.approach(59_999);
    const early = exited;
    await clock.advance(1);
    await serving;
    const thread = await stored(farState, 0);
    const quiet = pipePair();
    let stayed = true;
    const staying = serveLink(quiet.far, clock.clock).then(() => {
      stayed = false;
    });
    const listener = handCaller(quiet.near);
    await listener.request(HELLO);
    const cursor = listener.firstEvent(2);
    await listener.request({ method: "subscribe", params: { thread, all_scope: true } });
    await listener.note({ method: "credit", params: { sub: 2, n: 64 } });
    await cursor;
    await clock.pass(180_000);
    const quietStays = stayed;
    quiet.cut();
    await staying;

    expect({
      before: "result" in before,
      after: "error" in after,
      dispatched,
      early,
      late: exited,
      quietStays,
    }).toEqual({
      before: true,
      after: true,
      dispatched: 1,
      early: false,
      late: true,
      quietStays: true,
    });
  });

  for (const via of PIPE_LINKS)
    test(`L24 [${via}] a pipe killed while a turn runs: a fresh client later reads success for that turn`, async () => {
      const { rig, over } = kit();
      rig.hold();
      const first = over(via);
      const created = await first.link.call("thread_create", {
        harness: "echo",
        name: "held",
        prompt: "work",
      });
      const view = created.kind === "ok" ? created["thread"] : undefined;
      const thread = isRecord(view) ? view["thread"] : undefined;
      if (typeof thread !== "string")
        throw new Error(`no thread created: ${JSON.stringify(created)}`);
      if (!(await waitForFile(rig.held, WAIT_MS))) throw new Error("the turn was never held");
      first.opened[0]?.cut();
      rig.release();

      const read = await over(via).link.call(
        "thread_read",
        { thread, wait_ms: WAIT_MS },
        { byId: true },
      );

      const turn = read.kind === "ok" ? read["turn"] : undefined;
      expect(isRecord(turn) ? [turn["status"], turn["response"]] : read).toEqual([
        "success",
        "echo: work",
      ]);
    });

  test("L25 [local] close() twice, and a later call, hello or subscription answers link_closed", async () => {
    const link = linkTo(kit().reach.client().settings, LOCAL);
    await link.call("thread_list", {});

    await Promise.all([link.close(), link.close()]);

    expect(await afterClose(link)).toEqual(CLOSED);
  });

  test("L25 [exec] close() twice, and a later call, hello or subscription answers link_closed and starts no reach", async () => {
    const { reach } = kit();
    const link = linkTo(reach.client().settings, "peer");
    await link.call("thread_list", {});

    await Promise.all([link.close(), link.close()]);
    const started = reach.starts().length;
    const later = await afterClose(link);

    expect({ later, reached: reach.starts().length - started }).toEqual({
      later: CLOSED,
      reached: 0,
    });
  });

  for (const via of PIPE_LINKS)
    test(`L25 [${via}] close() twice tears down once, and a later call, hello or subscription answers link_closed`, async () => {
      const route = kit().over(via);
      await route.link.call("thread_list", {});

      await Promise.all([route.link.close(), route.link.close()]);
      const later = await afterClose(route.link);

      const closes = callerFrames(route.opened.flatMap((pair) => pair.sent())).filter(
        (frame) => "id" in frame && frame.method === "close",
      );
      expect({ closes: closes.length, opened: route.opened.length, later }).toEqual({
        closes: 1,
        opened: 1,
        later: CLOSED,
      });
    });
};
