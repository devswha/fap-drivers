import { expect, test } from "bun:test";
import type { ReadBatch } from "../src/device/poll-many-on.ts";
import { watchPolls } from "../src/device/watch-polls.ts";
import { TurnId } from "../src/core/primitives/ids.ts";

test("eight pointers on two watchers hold two hc execs, and none once all eight finish", async () => {
  const threads = Array.from({ length: 8 }, (_, i) => `thread-${i}`);
  const stop = new AbortController();
  const held = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const parked = Promise.withResolvers<void>();
  const long: string[][] = [];
  let inFlight = 0;
  let peak = 0;
  let completed = 0;
  const read: ReadBatch = async (_device, specs, wait) => {
    peak = Math.max(peak, ++inFlight);
    try {
      if (wait > 0) {
        long.push(specs.map((s) => s.thread));
        if (long.length > 2) throw new Error("a parked watcher still started a long poll");
        if (long.length === 2) held.resolve();
        await finished.promise;
        if (++completed === 2) parked.resolve();
      }
      return { token: "same", rows: specs.map(() => ({ seq: 5, events: [], active: wait === 0 })) };
    } finally {
      inFlight--;
    }
  };
  const watchers = [watchPolls(read, 60_000, stop.signal), watchPolls(read, 60_000, stop.signal)];
  const streams = watchers.flatMap((watcher) =>
    threads.map((thread) => watcher.subscribe({ device: "peer", thread }, {}, stop.signal)),
  );
  try {
    await Promise.all(streams.map((stream) => stream.next()));
    await held.promise;
    expect({ long, inFlight }).toEqual({ long: [threads, threads], inFlight: 2 });
    finished.resolve();
    await parked.promise;
    await Promise.all(watchers.map((watcher) => watcher.drained()));
    expect({ peak, calls: long.length, inFlight }).toEqual({ peak: 2, calls: 2, inFlight: 0 });
  } finally {
    stop.abort();
    finished.resolve();
    await Promise.all(streams.map((stream) => stream.return(undefined)));
  }
});

test("an active-only poll yields its slot to catch up a parked sibling after a writer wake", async () => {
  const end = new AbortController();
  const sent = Promise.withResolvers<void>();
  const event = {
    kind: "assistant",
    seq: 6,
    turn_id: TurnId("t0002"),
    at: "",
    text: "caught up",
  } as const;
  const reads: { threads: string[]; wait: number; since: string }[] = [];
  const read: ReadBatch = async (_device, specs, wait, _signal, since) => {
    reads.push({ threads: specs.map((s) => s.thread), wait, since });
    if (reads.length === 2) await sent.promise;
    const afterSend = reads.length >= 2;
    return {
      token: afterSend ? "new" : "old",
      rows: specs.map(({ thread }) => ({
        seq: afterSend && thread === "parked" ? 6 : 5,
        events: afterSend && thread === "parked" ? [event] : [],
        active: !afterSend && thread === "busy",
      })),
    };
  };
  const polls = watchPolls(read, 60_000, end.signal);
  const listen = (thread: string) => polls.subscribe({ device: "peer", thread }, {}, end.signal);
  const busy = listen("busy"),
    parked = listen("parked");
  try {
    await Promise.all([busy.next(), parked.next()]);
    sent.resolve();
    await polls.drained();
    expect(reads).toEqual([
      { threads: ["busy", "parked"], wait: 0, since: "initial" },
      { threads: ["busy"], wait: 60_000, since: "old" },
      { threads: ["parked"], wait: 0, since: "new" },
    ]);
    expect((await parked.next()).value).toEqual(event);
  } finally {
    end.abort();
    sent.resolve();
    await Promise.all([busy.return(undefined), parked.return(undefined), polls.drained()]);
  }
});
