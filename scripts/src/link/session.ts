import type { Json } from "../core/disk/files.ts";
import type { ErrorBody } from "../core/primitives/result.ts";
import {
  encode,
  ERROR_REPLY,
  hostFrame,
  type CallerNote,
  type HostFrame,
  type Reply,
  type Request,
  type SubscribeParams,
} from "./frames.ts";
import type { Phase } from "./outcome.ts";
import { IDLE_MS, logEndFailure, unwaited, type Clock, type Pipe } from "./pipe.ts";

// One open pipe on the caller's side. It numbers the requests, matches each reply to its request
// by id, hands each subscription the notifications sent under its id, and says what became of a
// request whose reply never came: never fully written (`not_reached`), never run because the pipe
// takes no new request (`not_reached`, `declined`), or written and lost (`unanswered`). A deadline
// that passes gives up its own request alone while the host has sent anything since the request
// went out; a pipe silent all that time is taken for stalled and ended at once, and everything
// else on it is lost the same way. A pipe takes no new request once its host declined one, having
// said goodbye (link/serve.ts), or once it sat idle as long as a host waits before that goodbye;
// it is ended as soon as nothing rides it.

export type Lost = {
  readonly kind: "lost";
  readonly phase: Phase;
  readonly aborted?: true;
  /** Lost to its deadline: a stall or a late request, not an end the far side chose. */
  readonly overdue?: true;
  /** Never run: declined by a host that said goodbye, or by a pipe taking no new request. */
  readonly declined?: true;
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
  let retired = false;
  let cause: string | undefined;
  // How many lines the host has sent: one more since a request went out shows the pipe alive.
  let heard = 0;
  const pending = new Map<number, Pending>();
  const listeners = new Map<number, Listener>();
  const { promise: gone, resolve: die } = Promise.withResolvers<void>();
  let busy = false;
  let idleSince = clock.now();
  let leaving: Promise<void> | undefined;

  const farewell = (): Promise<void> => {
    leaving ??= (async () => {
      if (!dead) {
        const id = nextId++;
        await pipe.write(encode({ id, method: "close", params: {} })).catch(() => undefined);
      }
      await pipe.close();
      await gone;
    })();
    return leaving;
  };

  // Told after every change of what waits on the pipe: the pipe's hold (Pipe.hold), when the pipe
  // last fell idle, and the end of a retired pipe once nothing rides it.
  const changed = (): void => {
    const waiting = pending.size > 0 || listeners.size > 0;
    if (waiting !== busy) {
      busy = waiting;
      if (!busy) idleSince = clock.now();
      pipe.hold?.(busy);
    }
    if (!busy && retired && !dead) unwaited(farewell());
  };

  const takes = (): boolean => !dead && !retired && (busy || clock.now() - idleSince < IDLE_MS);

  const unsent = (): Lost | undefined => {
    if (dead) return { kind: "lost", phase: "not_reached" };
    return takes() ? undefined : { kind: "lost", phase: "not_reached", declined: true };
  };

  // The host had said goodbye when it read this request and ran none of it: the request may go
  // again on a fresh pipe, and this one takes nothing new.
  const decline = (id: number): void => {
    retired = true;
    listeners.delete(id);
    pending.get(id)?.settle({ kind: "lost", phase: "not_reached", declined: true });
    changed();
  };

  const route = (frame: HostFrame): void => {
    if (!("method" in frame)) {
      if ("error" in frame && frame.error.code === ERROR_REPLY.not_dispatched) decline(frame.id);
      else pending.get(frame.id)?.settle({ kind: "reply", reply: frame });
      return;
    }
    const listener = listeners.get(frame.params.sub);
    if (frame.method === "event") {
      listener?.event(frame.params.event);
      return;
    }
    listeners.delete(frame.params.sub);
    changed();
    listener?.end(frame.params.error);
  };

  const read = async (): Promise<void> => {
    let lines: AsyncIterator<string> | undefined;
    try {
      lines = pipe.lines[Symbol.asyncIterator]();
      for (;;) {
        const line = await lines.next();
        if (line.done === true) break;
        heard += 1;
        const frame = hostFrame(line.value);
        if (frame === undefined) break;
        route(frame);
      }
    } catch (error) {
      cause = error instanceof Error ? error.message : String(error);
    } finally {
      dead = true;
      // A request whose write is still under way is settled by that write; a subscription still
      // waiting for its answer hears the loss through that answer.
      const asking = new Set(pending.keys());
      for (const entry of [...pending.values()])
        if (entry.written) entry.settle({ kind: "lost", phase: "unanswered" });
      const left = [...listeners].filter(([sub]) => !asking.has(sub));
      listeners.clear();
      changed();
      // Iterator cleanup may itself wait for EOF. Start both ends independently
      // and join them even if a subscriber or the provider throws synchronously.
      const results = await Promise.allSettled([
        ...left.map(async ([, listener]) => listener.lost()),
        Promise.resolve().then(() => pipe.close()),
        Promise.resolve().then(() => lines?.return?.()),
      ]);
      die();
      for (const result of results) if (result.status === "rejected") logEndFailure(result.reason);
    }
  };
  unwaited(read());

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
        if (!pending.delete(id)) return;
        changed();
        resolve(sent);
      },
    };
    pending.set(id, entry);
    changed();
    try {
      await pipe.write(line);
    } catch {
      listeners.delete(id);
      entry.settle({ kind: "lost", phase: "not_reached" });
      return promise;
    }
    // A consumer can leave while its write is still in flight.
    if (!pending.has(id)) return promise;
    entry.written = true;
    if (dead) entry.settle({ kind: "lost", phase: "unanswered" });
    const since = heard;
    // Stopped once the line is out, the host is told, and a reply it still sends finds no one.
    const stop = (): void => {
      void notify({ method: "cancel", params: { id } });
      entry.settle({ kind: "lost", phase: "unanswered", aborted: true });
    };
    // Past the deadline, a host that sent anything since is alive and late with this request
    // alone: it is told to drop it. One silent all along has stalled the pipe, which is dead at
    // once, so a read sent again goes to a fresh pipe, and is ended.
    const timer = new AbortController();
    void clock.after(deadline_ms, timer.signal).then(() => {
      if (timer.signal.aborted || !pending.has(id)) return;
      listeners.delete(id);
      if (heard > since) void notify({ method: "cancel", params: { id } });
      else {
        dead = true;
        unwaited(pipe.close());
      }
      entry.settle({ kind: "lost", phase: "unanswered", overdue: true });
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
    /** Whether a new request may go on this pipe; one that may not goes on a fresh pipe. */
    takes,
    /** Why the pipe failed while it was read, when it failed rather than ended. */
    cause: (): string | undefined => cause,
    notify,
    request: (frame: Unnumbered, deadline_ms: number, signal?: AbortSignal): Promise<Sent> => {
      if (signal?.aborted === true)
        return Promise.resolve({ kind: "lost", phase: "not_reached", aborted: true });
      const refused = unsent();
      if (refused !== undefined) return Promise.resolve(refused);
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
      const refused = unsent();
      if (refused !== undefined) return { sub, sent: Promise.resolve<Sent>(refused) };
      listeners.set(sub, listener);
      changed();
      const sent = exchange(sub, encode({ id: sub, method: "subscribe", params }), deadline_ms);
      void notify({ method: "credit", params: { sub, n: credit } });
      return { sub, sent };
    },
    unlisten: (sub: number): void => {
      if (!listeners.delete(sub)) return;
      // The abandoned handshake must not keep the pipe busy or time out siblings.
      pending.get(sub)?.settle({ kind: "lost", phase: "unanswered", aborted: true });
      changed();
    },
    /**
     * Takes no new request from now on, and ends the pipe once nothing rides it: resolves once it
     * has, when nothing did. A pipe that fails to end is logged where its end began (unwaited).
     */
    retire: (): Promise<void> => {
      retired = true;
      changed();
      return busy ? Promise.resolve() : gone;
    },
    close: async (): Promise<void> => {
      await pipe.close();
      await gone;
    },
    /** Tells the host this caller is done with the pipe, then ends it. */
    farewell,
  };
};
