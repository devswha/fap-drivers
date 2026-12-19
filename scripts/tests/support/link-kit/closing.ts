import { expect, test } from "bun:test";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import type { Harness } from "../../../sdk.ts";
import { eventsFile } from "../../../src/core/events/events.ts";
import { ThreadId } from "../../../src/core/primitives/ids.ts";
import { Refusal } from "../../../src/core/primitives/result.ts";
import { threadPath } from "../../../src/core/thread-store/store.ts";
import { LOCAL } from "../../../src/device/reach.ts";
import { answerCall } from "../../../src/link/answer.ts";
import { linkTo, type Delivered } from "../../../src/link/link.ts";
import type { Answer } from "../../../src/link/serve.ts";
import { failure } from "./failures.ts";
import { replyLines, ROUTES, type Kit, type Route } from "./kit.ts";
import { seqOf } from "./stream-reads.ts";

// L34 to L36: a client's close() ends what that client holds and nothing of another client of its
// caller, which shares its route and its pipe. The other's subscription goes on to its next event
// on every route, and its call under way is answered; a subscription whose own link is open never
// ends as if it had been closed when the pipe under it is ended.

const RENAME = { thread: "0f4c9a52-8d3b-4e7a-9c1d-2b6e8f0a1c3d", name: "renamed" };

// Two clients that agree on all a caller is, the device their thread is on and its state folder.
const callersOn = (kit: Kit, route: Route) => {
  if (route === "pipe") {
    const { client, again } = kit.passing();
    return { stays: client, closes: again(), device: "piped", state: kit.farState };
  }
  const state = route === "local" ? join(kit.rig.base, "state") : kit.reach.there.settings.stateDir;
  const device = route === "local" ? LOCAL : "peer";
  return { stays: kit.reach.client(), closes: kit.reach.client(), device, state };
};

const followed = (client: Harness, device: string, thread: string) => {
  const values = linkTo(client.settings, device).subscribe({
    thread,
    all_scope: true,
    replay: true,
  });
  return values[Symbol.asyncIterator]();
};

// What a subscription's next value was: its seq, `done`, or the reason it was refused with.
const outcome = (next: Promise<IteratorResult<Delivered>>): Promise<unknown> =>
  next.then(
    (result) => (result.done === true ? "done" : seqOf(result.value)),
    (error: unknown) => (error instanceof Refusal ? error.body.details?.["reason"] : error),
  );

export const closingClauses = (kit: () => Kit, routes: readonly Route[] = ROUTES) => {
  for (const route of routes)
    test(`L34 [${route}] one of two clients of a caller closes: its own subscription ends, and the other's goes on to its next event`, async () => {
      const current = kit();
      const { stays, closes, device, state } = callersOn(current, route);
      const thread = await current.stored(state, 1);
      const kept = followed(stays, device, thread);
      const own = followed(closes, device, thread);
      // Both end whatever happens, so a clause that fails leaves no reach running.
      try {
        for (const iterator of [kept, own])
          for (let taken = 0; taken < 2; taken += 1) await iterator.next();

        await closes.close();

        await appendFile(eventsFile(threadPath(state, ThreadId(thread))), replyLines(2, 2));
        const seen = { kept: await outcome(kept.next()), own: await outcome(own.next()) };
        expect(seen).toEqual({ kept: 2, own: "done" });
      } finally {
        await Promise.all([kept.return?.(), own.return?.()]);
        await Promise.all([stays.close(), closes.close()]);
      }
    });

  test("L35 [selected] one of two clients of a caller closes: its own call under way is stopped, and the other's call under way is answered", async () => {
    const asked = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let renames = 0;
    const answer: Answer = async (op, ...rest) => {
      if (op !== "thread_rename") return answerCall(op, ...rest);
      renames += 1;
      if (renames === 2) asked.resolve();
      await gate.promise;
      return { kind: "ok", renamed: true };
    };
    const { client: stays, again } = kit().passing({ answer });
    const closes = again();
    const [kept, own] = [stays, closes].map((client) =>
      linkTo(client.settings, "piped").call("thread_rename", RENAME, { byId: true }),
    );
    await asked.promise;

    await closes.close();

    gate.resolve();
    const answered = { kept: (await kept)?.kind, own: own && failure(await own) };
    await stays.close();
    expect(answered).toEqual({ kept: "ok", own: { reason: "aborted", phase: "unanswered" } });
  });

  test("L36 [selected] a subscription whose own link is open, on a pipe another link of its caller ended, ends with link_closed, never done", async () => {
    const { farState, passing, stored } = kit();
    const thread = await stored(farState, 1);
    const { client } = passing();
    const mine = linkTo(client.settings, "piped");
    const values = mine.subscribe({ thread, all_scope: true, replay: true });
    const iterator = values[Symbol.asyncIterator]();
    try {
      for (let taken = 0; taken < 2; taken += 1) await iterator.next();
      const pending = outcome(iterator.next());

      await linkTo(client.settings, "piped").close();

      expect(await pending).toBe("link_closed");
    } finally {
      await mine.close();
    }
  });
};
