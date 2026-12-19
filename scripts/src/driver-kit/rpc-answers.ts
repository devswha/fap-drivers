import type { HarnessEvent } from "./contract.ts";
import { onChildEnd, type RpcChild } from "./rpc-child.ts";
import type { Answered, Frame } from "./specs.ts";

/** Waits that a test can drive: `sleep` resolves after `ms`, or at once when `signal` aborts. */
export type Clock = { readonly sleep: (ms: number, signal: AbortSignal) => Promise<void> };

export const systemClock: Clock = {
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    }),
};

// How long a child that is not ready yet may leave an answer it waits for unread. An engine that
// reads no input until it has started, while its start waits on that answer, never gets there.
export const START_STALL_MS = 60_000;

export type Answering = {
  /** Resolves with the notice of the answer a starting child left unread past the deadline. */
  readonly stalled: Promise<string>;
  /** The child is ready: it reads its input, so no answer can strand it any more. */
  readonly ready: () => void;
};

// Answers every frame the harness blocks on for the child's whole life, and says each decision
// through `tell`, inside a turn or held for the next one.
export const answerFrames = (
  answer: (frame: Frame) => Answered | undefined,
  child: RpcChild,
  tell: (event: HarnessEvent) => void,
  clock: Clock,
): Answering => {
  const done = new AbortController();
  const stall = Promise.withResolvers<string>();
  const unread = new Set<Answered>();
  let ready = false;
  void onChildEnd(child.child, () => {
    done.abort();
  });
  child.listen((frame) => {
    for (const waiting of unread) if (waiting.receipt?.(frame) === true) unread.delete(waiting);
    const answered = answer(frame);
    if (answered === undefined) return;
    child.send(answered.reply);
    tell({ type: "notice", text: answered.notice });
    if (ready || done.signal.aborted || answered.receipt === undefined) return;
    unread.add(answered);
    void clock.sleep(START_STALL_MS, done.signal).then(() => {
      if (!done.signal.aborted && unread.has(answered)) stall.resolve(answered.notice);
    });
  });
  return {
    stalled: stall.promise,
    ready: () => {
      ready = true;
      done.abort();
    },
  };
};
