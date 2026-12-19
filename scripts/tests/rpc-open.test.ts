import { expect, test } from "bun:test";
import { openUnlessInterrupted } from "../src/driver-kit/rpc-open.ts";

// A child's open races the turn's interrupt: an open the agent never answers must not hold the
// turn, and one that answered first keeps its ref.

const never = new Promise<undefined>(() => undefined);

test("an interrupt overtakes an open the agent never answers", async () => {
  const interrupt = new AbortController();
  const opened = openUnlessInterrupted(never, interrupt.signal);
  interrupt.abort();
  expect(await opened).toEqual({ kind: "interrupted" });
});

test("an interrupt already asked before the open ends it at once", async () => {
  const interrupt = new AbortController();
  interrupt.abort();
  expect(await openUnlessInterrupted(never, interrupt.signal)).toEqual({ kind: "interrupted" });
});

test("an open that answers keeps its ref, and one that throws keeps its error", async () => {
  const signal = new AbortController().signal;
  expect(await openUnlessInterrupted(Promise.resolve({ id: "s1" }), signal)).toEqual({
    kind: "opened",
    ref: { id: "s1" },
  });
  const error = new Error("refused");
  expect(await openUnlessInterrupted(Promise.reject(error), signal)).toEqual({
    kind: "failed",
    error,
  });
  expect(await openUnlessInterrupted(undefined, signal)).toEqual({
    kind: "opened",
    ref: undefined,
  });
});
