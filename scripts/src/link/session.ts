import type { Json } from "../core/files.ts";
import type { ErrorBody } from "../core/result.ts";
import {
  encode,
  hostFrame,
  type CallerNote,
  type HostFrame,
  type Reply,
  type Request,
  type SubscribeParams,
} from "./frames.ts";
import type { Phase } from "./outcome.ts";
import type { Clock, Pipe } from "./pipe.ts";

// One open pipe on the caller's side. It numbers the requests, matches each reply to its request
// by id, hands each subscription the notifications sent under its id, and says what became of a
// request whose reply never came: never fully written (`not_reached`), or written and lost
// (`unanswered`). A deadline that passes ends the whole pipe: a host that keeps one reply past it
// is taken for a stalled pipe, and everything else on it is lost the same way.

export type Lost = {
  readonly kind: "lost";
  readonly phase: Phase;
  readonly aborted?: true;
  /** Lost to its deadline, the pipe still open: a stall, not an end the far side chose. */
  readonly overdue?: true;
};
export type Sent = { readonly kind: "reply"; readonly reply: Reply } | Lost;

/** What a subscription hears on a session once its request was answered. */
export type Listener = {
  readonly event: (event: Json) => void;
  readonly end: (error?: ErrorBody) => void;
  readonly lost: () => void;
};

type Unnumbered<R = Request> = R extends Request ? Omit<R, "id"> : never;
type Pending = { written: boolean; readonly settle: (sent: Sent) => void };

export type Session = ReturnType<typeof sessionOver>;

export const sessionOver = (pipe: Pipe, clock: Clock) => {
  let nextId = 1;
  let dead = false;
  let cause: string | undefined;
  const pending = new Map<number, Pending>();
  const listeners = new Map<number, Listener>();
  const { promise: gone, resolve: die } = Promise.withResolvers<void>();

  const route = (frame: HostFrame): void => {
    if (!("method" in frame)) {
      pending.get(frame.id)?.settle({ kind: "reply", reply: frame });
      return;
    }
    const listener = listeners.get(frame.params.sub);
    if (frame.method === "event") {
      listener?.event(frame.params.event);
      return;
    }
    listeners.delete(frame.params.sub);
    listener?.end(frame.params.error);
  };

  // A pipe that fails while it is read has ended all the same; why goes with every loss.
  const next = async (lines: AsyncIterator<string>): Promise<string | undefined> => {
    try {
      const read = await lines.next();
      return read.done === true ? undefined : read.value;
    } catch (error) {
      cause = error instanceof Error ? error.message : String(error);
      return undefined;
    }
  };

  const read = async (): Promise<void> => {
    const lines = pipe.lines[Symbol.asyncIterator]();
    try {
      for (let line = await next(lines); line !== undefined; line = await next(lines)) {
        const frame = hostFrame(line);
        // A host that sends what is no frame cannot be followed any further.
        if (frame === undefined) break;
        route(frame);
      }
    } finally {
      await lines.return?.();
      dead = true;
      // A request whose write is still under way is settled by that write; a subscription still
      // waiting for its answer hears the loss through that answer.
      const asking = new Set(pending.keys());
      for (const entry of [...pending.values()])
        if (entry.written) entry.settle({ kind: "lost", phase: "unanswered" });
      const left = [...listeners].filter(([sub]) => !asking.has(sub));
      listeners.clear();
      for (const [, listener] of left) listener.lost();
      await pipe.close();
      die();
    }
  };
  void read();

  const notify = async (note: CallerNote): Promise<void> => {
    if (dead) return;
    // A notification the pipe no longer takes is moot: the end of the pipe reaches every request
    // and subscription through the reader above.
    await pipe.write(encode(note)).catch(() => undefined);
  };

  const exchange = async (
    id: number,
    line: string,
    deadline_ms: number,
    signal?: AbortSignal,
  ): Promise<Sent> => {
    const { promise, resolve } = Promise.withResolvers<Sent>();
    const entry: Pending = {
      written: false,
      settle: (sent) => {
        if (pending.delete(id)) resolve(sent);
      },
    };
    pending.set(id, entry);
    try {
      await pipe.write(line);
    } catch {
      entry.settle({ kind: "lost", phase: "not_reached" });
      return promise;
    }
    entry.written = true;
    if (dead) entry.settle({ kind: "lost", phase: "unanswered" });
    // Stopped once the line is out, the host is told, and a reply it still sends finds no one.
    const stop = (): void => {
      void notify({ method: "cancel", params: { id } });
      entry.settle({ kind: "lost", phase: "unanswered", aborted: true });
    };
    const timer = new AbortController();
    void clock.after(deadline_ms, timer.signal).then(() => {
      if (timer.signal.aborted) return;
      entry.settle({ kind: "lost", phase: "unanswered", overdue: true });
      void pipe.close();
    });
    if (signal?.aborted === true) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    try {
      return await promise;
    } finally {
      timer.abort();
      signal?.removeEventListener("abort", stop);
    }
  };

  return {
    gone,
    alive: (): boolean => !dead,
    /** Why the pipe failed while it was read, when it failed rather than ended. */
    cause: (): string | undefined => cause,
    notify,
    request: (frame: Unnumbered, deadline_ms: number, signal?: AbortSignal): Promise<Sent> => {
      if (signal?.aborted === true)
        return Promise.resolve({ kind: "lost", phase: "not_reached", aborted: true });
      if (dead) return Promise.resolve({ kind: "lost", phase: "not_reached" });
      const id = nextId++;
      return exchange(id, encode({ id, ...frame }), deadline_ms, signal);
    },
    /**
     * Sends a subscription and the credit it opens with, its id doubling as the subscription's.
     * The listener hears its events from the first one the host sends.
     */
    subscribe: (
      params: SubscribeParams,
      credit: number,
      deadline_ms: number,
      listener: Listener,
    ) => {
      const sub = nextId++;
      if (dead) return { sub, sent: Promise.resolve<Sent>({ kind: "lost", phase: "not_reached" }) };
      listeners.set(sub, listener);
      const sent = exchange(sub, encode({ id: sub, method: "subscribe", params }), deadline_ms);
      void notify({ method: "credit", params: { sub, n: credit } });
      return { sub, sent };
    },
    unlisten: (sub: number): void => {
      listeners.delete(sub);
    },
    close: async (): Promise<void> => {
      await pipe.close();
      await gone;
    },
    /** Tells the host this caller is done with the pipe, then ends it. */
    farewell: async (): Promise<void> => {
      if (!dead) {
        const id = nextId++;
        await pipe.write(encode({ id, method: "close", params: {} })).catch(() => undefined);
      }
      await pipe.close();
      await gone;
    },
  };
};
