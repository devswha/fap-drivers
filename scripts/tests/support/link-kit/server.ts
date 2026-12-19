import { expect, test } from "bun:test";
import { isRecord } from "../../../src/core/files.ts";
import { waitForFile } from "../../../src/core/files.ts";
import { Refusal, type Result } from "../../../src/core/result.ts";
import { serveLink } from "../../../src/link/serve.ts";
import { WAIT_MS } from "../client.ts";
import { callerFrames, pipePair } from "../fault-pipe.ts";
import { handCaller } from "./by-hand.ts";
import type { Kit } from "./kit.ts";

// L23 to L25: the host's lifetime, a turn that outlives its pipe, and a link closed for good.

const reasonOf = (result: Result<object>): unknown =>
  result.kind === "error"
    ? new Refusal(result.error.code, result.error.message, result.error).body.details?.["reason"]
    : result.kind;

export const serverClauses = (kit: () => Kit) => {
  test("L23 [pipe] the server exits at 60 000 idle ms and not at 59 999, and stays while a quiet subscription is open", async () => {
    const { clock, farState, stored } = kit();
    const idle = pipePair();
    let exited = false;
    const serving = serveLink(idle.far, clock.clock).then(() => {
      exited = true;
    });
    await handCaller(idle.near).request({ method: "hello", params: { versions: [1] } });
    await clock.advance(59_999);
    const early = exited;
    await clock.advance(1);
    await serving;
    const thread = await stored(farState, 0);
    const quiet = pipePair();
    let stayed = true;
    const staying = serveLink(quiet.far, clock.clock).then(() => {
      stayed = false;
    });
    const caller = handCaller(quiet.near);
    await caller.request({ method: "hello", params: { versions: [1] } });
    const cursor = caller.firstEvent(2);
    await caller.request({ method: "subscribe", params: { thread, all_scope: true } });
    await caller.note({ method: "credit", params: { sub: 2, n: 64 } });
    await cursor;
    await clock.advance(120_000);
    const quietStays = stayed;
    quiet.cut();
    await staying;

    expect({ early, late: exited, quietStays }).toEqual({
      early: false,
      late: true,
      quietStays: true,
    });
  });

  test("L24 [pipe] a pipe killed while a turn runs: a fresh client later reads success for that turn", async () => {
    const { rig, piped } = kit();
    rig.hold();
    const first = piped();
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

    const read = await piped().link.call(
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

  test("L25 [pipe] close() twice tears down once, and a later call answers link_closed", async () => {
    const route = kit().piped();
    await route.link.call("thread_list", {});

    await Promise.all([route.link.close(), route.link.close()]);
    const later = await route.link.call("thread_list", {});

    const closes = callerFrames(route.opened.flatMap((pair) => pair.sent())).filter(
      (frame) => "id" in frame && frame.method === "close",
    );
    expect({ closes: closes.length, opened: route.opened.length, later: reasonOf(later) }).toEqual({
      closes: 1,
      opened: 1,
      later: "link_closed",
    });
  });
};
