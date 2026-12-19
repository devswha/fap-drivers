import { expect, test } from "bun:test";
import { join } from "node:path";
import type { WatchLine } from "../../../src/core/follow.ts";
import { Refusal } from "../../../src/core/result.ts";
import { savePointer } from "../../../src/device/pointers.ts";
import { LOCAL } from "../../../src/device/reach.ts";
import { pointerLines } from "../../../src/device/streams.ts";
import { callerFrame } from "../../../src/link/frames.ts";
import { linkTo, type Delivered, type Link } from "../../../src/link/link.ts";
import { callerFrames, hostFrames, settle, type PipePair } from "../fault-pipe.ts";
import type { Kit } from "./kit.ts";

// L14 to L18: one subscribe contract on every route: the start first, a resume without a repeat
// or a gap, a cut before the start said out loud, credit per subscription, and an end on demand.

const seqOf = (value: Delivered): number | undefined =>
  value.kind === "cursor" || "seq" in value ? value.seq : undefined;

const subscriptions = (pair: PipePair | undefined) =>
  callerFrames(pair?.sent() ?? []).flatMap((frame) =>
    "id" in frame && frame.method === "subscribe" ? [frame] : [],
  );

const cancels = (pair: PipePair | undefined) =>
  callerFrames(pair?.sent() ?? []).flatMap((frame) =>
    !("id" in frame) && frame.method === "cancel" ? [frame.params.id] : [],
  );

const subscribeCut = (open: number) =>
  open === 0
    ? {
        faults: [
          {
            at: "after" as const,
            when: (line: string) => callerFrame(line)?.method === "subscribe",
          },
        ],
      }
    : {};

export const streamClauses = (kit: () => Kit, routed: Map<string, Link>) => {
  for (const route of ["local", "exec", "pipe"] as const)
    test(`L14 [${route}] the first value of a subscription is the cursor`, async () => {
      const { rig, reach, farState, piped, stored } = kit();
      const settings = reach.client().settings;
      const state = {
        local: join(rig.base, "state"),
        exec: reach.there.settings.stateDir,
        pipe: farState,
      };
      const thread = await stored(state[route], 3);
      const link =
        route === "pipe" ? piped().link : linkTo(settings, route === "local" ? LOCAL : "peer");
      const params = { thread, all_scope: true, from_seq: 2, until_idle: true };

      const [first] = await Array.fromAsync(link.subscribe(params));
      await link.close();

      expect(first).toEqual({ kind: "cursor", seq: 1 });
    });

  test("L15 [pipe] a pipe that dies after seq 4 was handed over is redialled from seq 5, with no repeat and no gap", async () => {
    const { farState, piped, stored } = kit();
    const thread = await stored(farState, 9);
    const route = piped();
    const values = route.link.subscribe({ thread, all_scope: true, replay: true });
    const iterator = values[Symbol.asyncIterator]();
    const seqs: (number | undefined)[] = [];
    const pull = async (): Promise<void> => {
      const next = await iterator.next();
      if (next.done === true) throw new Error("the subscription ended");
      seqs.push(seqOf(next.value));
    };
    for (let taken = 0; taken < 5; taken += 1) await pull();
    route.opened[0]?.cut();
    while (seqs.at(-1) !== 9) await pull();
    await iterator.return?.();

    expect({
      asked: subscriptions(route.opened[1]).map((frame) => frame.params.from_seq),
      seqs,
    }).toEqual({ asked: [5], seqs: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] });
  });

  test("L16 [pipe] a cut before the cursor with no start ends with cursor_unknown, and watch --all prints one notice", async () => {
    const { farState, piped, reach, stored } = kit();
    const thread = await stored(farState, 2);
    const direct = piped({ pair: subscribeCut });
    const ended = await Array.fromAsync(direct.link.subscribe({ thread, all_scope: true })).then(
      () => undefined,
      (error: unknown) => (error instanceof Refusal ? error.body.details?.["reason"] : error),
    );
    routed.set("watched", piped({ pair: subscribeCut, device: "watched" }).link);
    const { settings } = reach.client();
    await savePointer(settings.stateDir, {
      id: "p1",
      kind: "reach",
      reach: "ssh",
      device: "watched",
      harness: "echo",
      name: "afar",
      thread,
      idempotency_key: "k1",
      state: "open",
      last_seen: null,
    });
    // The first line watch --all prints: the notice, or, had the cut gone unsaid, an event of the
    // subscription redialled after it.
    const stop = new AbortController();
    const lines: WatchLine[] = [];
    try {
      for await (const line of pointerLines(settings, stop.signal)) {
        lines.push(line);
        stop.abort();
      }
    } finally {
      routed.delete("watched");
    }

    expect({ ended, lines }).toEqual({
      ended: "cursor_unknown",
      lines: [
        { name: "watched/afar", notice: expect.stringContaining("before its start was known") },
      ],
    });
  });

  test("L17 [pipe] a consumer that stops pulling receives at most 64 further events while a second subscription keeps flowing", async () => {
    const { farState, piped, stored } = kit();
    const thread = await stored(farState, 200);
    const route = piped();
    const held = route.link.subscribe({ thread, all_scope: true, replay: true });
    const stalled = held[Symbol.asyncIterator]();
    await stalled.next();
    const flowing = await Array.fromAsync(
      route.link.subscribe({ thread, all_scope: true, replay: true, until_idle: true }),
    );
    const [pair] = route.opened;
    const [first] = subscriptions(pair);
    const further =
      hostFrames(pair?.replied() ?? []).filter(
        (frame) => "method" in frame && frame.method === "event" && frame.params.sub === first?.id,
      ).length - 1;
    await stalled.return?.();

    expect({ withinWindow: further <= 64, flowing: flowing.length }).toEqual({
      withinWindow: true,
      flowing: 202,
    });
  });

  test("L18 [pipe] return() on one iterator cancels that subscription only, and its pending next() resolves done", async () => {
    const { farState, piped, stored } = kit();
    const threads = [await stored(farState, 1), await stored(farState, 1)];
    const route = piped();
    const [first, second] = threads.map((thread) =>
      route.link.subscribe({ thread, all_scope: true, replay: true })[Symbol.asyncIterator](),
    );
    if (first === undefined || second === undefined) throw new Error("two subscriptions expected");
    for (const iterator of [first, second])
      for (let taken = 0; taken < 2; taken += 1) await iterator.next();
    const pending = first.next();
    let other = "pending";
    void second.next().then(() => (other = "settled"));
    await first.return?.();
    const done = await pending;
    await settle();
    const [pair] = route.opened;
    const [firstSub] = subscriptions(pair);
    const sent = { cancels: cancels(pair), other };
    await second.return?.();

    expect({ done, ...sent }).toEqual({
      done: { done: true, value: undefined },
      cancels: [firstSub?.id ?? 0],
      other: "pending",
    });
  });
};
