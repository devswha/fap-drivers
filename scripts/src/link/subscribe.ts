import type { FollowOptions } from "../core/calls/follow.ts";
import { Refusal, type ErrorBody } from "../core/primitives/result.ts";
import { deliveredOf } from "../device/subscription.ts";
import type { SubscribeParams } from "./frames.ts";
import type { Delivered, Subscribe } from "./link.ts";
import { linkFailure, type Phase } from "./outcome.ts";
import type { Clock } from "./pipe.ts";
import { redials } from "./redial.ts";
import type { Listener, Session } from "./session.ts";

// One subscription on the pipe route, as the caller iterates it. The host sends at most the
// credit this end granted: a window of 64 values, topped up when 32 are left as the consumer
// takes them, so a consumer that stops pulling holds back its own subscription and no other. A
// pipe that dies under it is redialled, from the `seq` after the last value handed over, so no
// value comes twice and none is skipped, a bounded number of times (redial.ts). A pipe that died
// after the request went out and before the start (the cursor) came back cannot be resumed when
// where it starts depends on when it is asked: it ends with `cursor_unknown` rather than start
// again later without a word.

const WINDOW = 64;
const LOW = 32;

/** How a subscription reaches the pipe it rides, whether its link was closed, and its clock. */
type Dial = {
  readonly device: string;
  readonly open: () => Promise<{ readonly session: Session }>;
  /**
   * Its own link's close alone: a pipe another link of the caller ended is lost as a pipe that died
   * is, and a redial that cannot open one ends with that refusal, never as done.
   */
  readonly closed: () => boolean;
  readonly deadline_ms: number;
  readonly clock: Clock;
};

type Feed = { readonly session: Session; sub: number; granted: number; taken: number };
type Entry = { readonly value: Delivered; readonly feed: Feed };
type Waiter = {
  readonly resolve: (result: IteratorResult<Delivered>) => void;
  readonly reject: (error: unknown) => void;
};

const DONE: IteratorReturnResult<undefined> = { done: true, value: undefined };

// A refusal the host ended the subscription with, as the per-call route reports one (exec.ts).
const refusalOf = (device: string, error: ErrorBody): Refusal =>
  new Refusal(error.code, error.message, {
    ...(error.next_action === undefined ? {} : { next_action: error.next_action }),
    details: { ...error.details, device },
  });

export const pipeSubscription = (
  dial: Dial,
  { signal, byId, ...asked }: Subscribe,
): AsyncIterableIterator<Delivered> => {
  const queue: Entry[] = [];
  const waiters: Waiter[] = [];
  let ended: { readonly error?: unknown } | undefined;
  let started = false;
  let feed: Feed | undefined;
  // The seq the first cursor said events start after, and the seq of the last value handed over.
  let start: number | undefined;
  let handed: number | undefined;
  const resume = redials(asked, dial.clock.now);
  // Aborted once the subscription ended, so a redial's pause is not waited out.
  const stopping = new AbortController();

  const frameOf = (options: FollowOptions): SubscribeParams => ({
    thread: asked.thread,
    ...(options.from_seq === undefined ? {} : { from_seq: options.from_seq }),
    ...(options.from_turn === undefined ? {} : { from_turn: options.from_turn }),
    ...(options.replay === undefined ? {} : { replay: options.replay }),
    ...(options.until_idle === undefined ? {} : { until_idle: options.until_idle }),
    ...(options.vocabulary === undefined ? {} : { vocabulary: options.vocabulary }),
    ...(asked.all_scope === true ? { all_scope: true } : {}),
    selector: byId === true ? "exact" : "bare",
  });

  const took = (from: Feed): void => {
    from.taken += 1;
    const left = from.granted - from.taken;
    if (feed !== from || left > LOW) return;
    from.granted += WINDOW - left;
    void from.session.notify({ method: "credit", params: { sub: from.sub, n: WINDOW - left } });
  };

  const settleWaiters = (): void => {
    if (ended === undefined || queue.length > 0) return;
    for (const waiter of waiters.splice(0)) {
      const { error } = ended;
      if (error === undefined) waiter.resolve(DONE);
      else {
        ended = {};
        waiter.reject(error);
      }
    }
  };

  const take = (): IteratorResult<Delivered> | undefined => {
    const entry = queue.shift();
    if (entry === undefined) return undefined;
    const { value } = entry;
    if (value.kind === "cursor" || "seq" in value) handed = value.seq;
    took(entry.feed);
    return { done: false, value };
  };

  const push = (entry: Entry): void => {
    queue.push(entry);
    const waiter = waiters.shift();
    const next = waiter === undefined ? undefined : take();
    if (waiter !== undefined && next !== undefined) waiter.resolve(next);
  };

  const finish = (error?: unknown): void => {
    if (ended !== undefined) return;
    ended = error === undefined ? {} : { error };
    stopping.abort();
    signal?.removeEventListener("abort", close);
    feed?.session.unlisten(feed.sub);
    feed = undefined;
    settleWaiters();
  };

  const lose = (phase: Phase): void => {
    feed = undefined;
    if (ended !== undefined) return;
    if (dial.closed()) {
      finish();
      return;
    }
    const next = resume.lost(handed ?? start, phase);
    if (next === "lost") {
      finish(linkFailure(dial.device, phase));
      return;
    }
    if (next === "cursor_unknown") {
      finish(linkFailure(dial.device, "unanswered", "cursor_unknown"));
      return;
    }
    // What was buffered past what the consumer took is asked for again; a start it has not taken
    // yet stays first in line.
    queue.splice(0, queue.length, ...queue.filter((entry) => entry.value.kind === "cursor"));
    void redial(next.options, next.pause_ms);
  };

  const redial = async (options: FollowOptions, pause_ms: number): Promise<void> => {
    if (pause_ms > 0) await dial.clock.after(pause_ms, stopping.signal);
    if (ended !== undefined) return;
    if (dial.closed()) finish();
    else await run(options);
  };

  const listen = (own: Feed): Listener => ({
    event: (json) => {
      if (feed !== own) return;
      const value = deliveredOf(JSON.stringify(json));
      // A value the caller cannot read, or the start of a redial, whose own start the consumer
      // already has, is never handed over and frees its credit all the same.
      if (
        value === undefined ||
        !resume.heard(value) ||
        (value.kind === "cursor" && start !== undefined)
      ) {
        took(own);
        return;
      }
      if (value.kind === "cursor") start = value.seq;
      push({ value, feed: own });
    },
    end: (error) => {
      if (feed === own) finish(error === undefined ? undefined : refusalOf(dial.device, error));
    },
    lost: () => {
      if (feed === own) lose("unanswered");
    },
  });

  const run = async (options: FollowOptions): Promise<void> => {
    let opened: { readonly session: Session };
    try {
      opened = await dial.open();
    } catch (error) {
      finish(dial.closed() ? undefined : error);
      return;
    }
    if (ended !== undefined) return;
    const own: Feed = { session: opened.session, sub: 0, granted: WINDOW, taken: 0 };
    const frame = frameOf(options);
    const { sub, sent } = opened.session.subscribe(frame, WINDOW, dial.deadline_ms, listen(own));
    own.sub = sub;
    feed = own;
    const answer = await sent;
    if (feed !== own) return;
    if (answer.kind === "lost") lose(answer.phase);
    else if ("error" in answer.reply)
      finish(
        new Refusal("device_unavailable", answer.reply.error.message, {
          details: { device: dial.device },
        }),
      );
  };

  // Ends the subscription for its consumer: the host is told to stop this one, and nothing else.
  function close(): void {
    const own = feed;
    feed = undefined;
    queue.splice(0);
    if (ended === undefined) ended = {};
    stopping.abort();
    signal?.removeEventListener("abort", close);
    if (own !== undefined) {
      own.session.unlisten(own.sub);
      void own.session.notify({ method: "cancel", params: { id: own.sub } });
    }
    settleWaiters();
  }
  if (signal?.aborted === true) close();
  else signal?.addEventListener("abort", close, { once: true });

  const iterator: AsyncIterableIterator<Delivered> = {
    next: () => {
      if (!started && ended === undefined) {
        started = true;
        void run(asked);
      }
      const taken = take();
      if (taken !== undefined) return Promise.resolve(taken);
      if (ended !== undefined) {
        const { error } = ended;
        ended = {};
        return error === undefined ? Promise.resolve(DONE) : Promise.reject(error);
      }
      return new Promise<IteratorResult<Delivered>>((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
    return: () => {
      close();
      return Promise.resolve(DONE);
    },
    [Symbol.asyncIterator]: () => iterator,
  };
  return iterator;
};
