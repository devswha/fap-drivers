import { expect, test } from "bun:test";
import { callerFrame } from "../src/link/frames.ts";
import { sessionOver } from "../src/link/session.ts";
import { pipeSubscription } from "../src/link/subscribe.ts";
import { pipePair } from "./support/fault-pipe.ts";
import { answer } from "./support/link-kit/by-hand.ts";
import { virtualClock } from "./support/virtual-clock.ts";

for (const phase of ["writing", "waiting", "deadline queued"]) {
  test(`return during subscribe (${phase}) cannot time out a sibling call`, async () => {
    const pair = pipePair();
    const time = virtualClock();
    const written = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const armed = Promise.withResolvers<void>();
    const due = Promise.withResolvers<void>();
    const holds: boolean[] = [];
    const session = sessionOver(
      {
        ...pair.near,
        hold: (busy) => {
          holds.push(busy);
        },
        async write(line) {
          await pair.near.write(line);
          if (callerFrame(line)?.method === "subscribe") {
            written.resolve();
            await release.promise;
          }
        },
      },
      {
        ...time.clock,
        after: (ms, signal) => {
          if (ms === 100) armed.resolve();
          if (ms === 100 && phase === "deadline queued") return due.promise;
          return time.clock.after(ms, signal);
        },
      },
    );
    const stream = pipeSubscription(
      {
        device: "peer",
        open: () => Promise.resolve({ session }),
        closed: () => false,
        clock: time.clock,
        deadline_ms: 100,
      },
      { thread: "t", all_scope: true },
    );
    try {
      const first = stream.next();
      await written.promise;
      if (phase !== "writing") {
        release.resolve();
        await armed.promise;
      }
      if (phase === "deadline queued") due.resolve();
      await stream.return?.();
      expect((await first).done).toBe(true);
      const afterReturn = holds.slice();
      release.resolve();
      const sibling = session.request(
        { method: "call", params: { op: "thread_list", params: {} } },
        1000,
      );
      // Advance through the discarded deadline even when its timer is correctly removed.
      const marker = time.clock.after(100);
      await time.advance(100);
      await marker;
      expect(session.takes()).toBe(true);
      await answer(pair.far, { id: 2, result: {} });
      expect((await sibling).kind).toBe("reply");
      expect(afterReturn).toEqual([true, false]);
      expect(pair.sent().filter((line) => callerFrame(line)?.method === "cancel")).toHaveLength(1);
    } finally {
      release.resolve();
      pair.cut();
      await session.gone;
    }
  });
}

test("a rejected subscription write releases the listener before redial", async () => {
  const pair = pipePair();
  const holds: boolean[] = [];
  const session = sessionOver(
    {
      ...pair.near,
      hold: (busy) => {
        holds.push(busy);
      },
      write: (line) =>
        callerFrame(line)?.method === "subscribe"
          ? Promise.reject(new Error("write failed"))
          : pair.near.write(line),
    },
    virtualClock().clock,
  );
  try {
    const sent = session.subscribe({ thread: "t" }, 64, 100, {
      event: () => undefined,
      end: () => undefined,
      lost: () => undefined,
    });
    expect(await sent.sent).toEqual({ kind: "lost", phase: "not_reached" });
    expect(holds).toEqual([true, false]);
  } finally {
    pair.cut();
    await session.gone;
  }
});
