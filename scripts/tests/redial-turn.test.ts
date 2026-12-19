import { expect, test } from "bun:test";
import { TurnId } from "../src/core/primitives/ids.ts";
import { resumed } from "../src/link/exec-stream.ts";
import type { Delivered } from "../src/link/link.ts";
import { linkFailure } from "../src/link/outcome.ts";
import { answer, framesOn } from "./support/link-kit/by-hand.ts";
import { helloBody, useKit } from "./support/link-kit/kit.ts";

const kit = useKit();
const cursor = { kind: "cursor", seq: 0 } as const;
const event = (seq: number, id: string) => ({
  kind: "assistant" as const,
  at: "2026-11-28T00:00:00.000Z",
  text: "answer",
  turn_id: TurnId(id),
  seq,
});
const earlier = event(1, "t9999");
const wanted = event(2, "t10000");

test("pipe redial by sequence keeps the initial turn boundary", async () => {
  const route = kit().piped({
    host: async (pair) => {
      for await (const frame of framesOn(pair.far)) {
        if (!("id" in frame)) continue;
        const { id } = frame;
        if (frame.method === "hello") await answer(pair.far, { id, result: helloBody() });
        if (frame.method !== "subscribe") continue;
        await answer(pair.far, { id, result: { sub: id } });
        await answer(pair.far, { method: "event", params: { sub: id, event: cursor } });
        if (frame.params.from_seq === undefined) {
          pair.cut();
          return;
        }
        for (const value of [earlier, wanted]) {
          await answer(pair.far, { method: "event", params: { sub: id, event: value } });
        }
        await answer(pair.far, { method: "end", params: { sub: id } });
      }
    },
  });
  const values = route.link.subscribe({ thread: "test", from_turn: wanted.turn_id });
  expect(await Array.fromAsync(values)).toEqual([cursor, wanted]);
  expect(route.opened).toHaveLength(2);
});

for (const useSeq of [false, true]) {
  test(`exec redial preserves ${useSeq ? "explicit sequence priority" : "the turn boundary"}`, async () => {
    const asks: (number | undefined)[] = [];
    const values = resumed(
      { from_turn: wanted.turn_id, ...(useSeq ? { from_seq: 1 } : {}) },
      {
        device: "peer",
        signal: new AbortController().signal,
        now: () => 0,
        pause: () => Promise.resolve(),
        async *dial(options): AsyncGenerator<Delivered> {
          asks.push(options.from_seq);
          yield cursor;
          if (asks.length === 1)
            throw linkFailure("peer", "unanswered", undefined, undefined, "exec");
          yield earlier;
          yield wanted;
          yield { kind: "idle" };
        },
      },
    );
    expect(await Array.fromAsync(values)).toEqual([
      cursor,
      ...(useSeq ? [earlier] : []),
      wanted,
      { kind: "idle" },
    ]);
    expect(asks).toEqual([useSeq ? 1 : undefined, 1]);
  });
}
