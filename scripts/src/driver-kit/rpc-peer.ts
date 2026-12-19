import type { Control } from "../core/requests/controls.ts";
import { openRequests, type Requests } from "../core/requests/requests.ts";
import type { HarnessEvent, ThreadContext, TurnIo } from "./contract.ts";
import type { Clock } from "./rpc-answers.ts";
import { onChildEnd, type RpcChild } from "./rpc-child.ts";
import { askOf } from "./rpc-follow.ts";
import type { Frame, Peer, PeerIo } from "./specs.ts";

// The kit's side of a spec's peer: each child gets its own, made before the child's ready probe so
// a request the harness makes while starting is answered too. Every frame of the child goes
// through the peer's `serve`, and a reply is written when it is ready. A request the peer raises
// goes to the running turn's requests, which read that turn's controls; the controls that are no
// answer reach the peer. The peer is closed once its child is gone, however it went.

type Channel<T> = {
  readonly items: AsyncIterable<T>;
  readonly push: (item: T) => void;
  readonly end: () => void;
};

const channel = <T>(): Channel<T> => {
  const queue: T[] = [];
  let wake: (() => void) | undefined;
  let ended = false;
  async function* items(): AsyncGenerator<T> {
    for (;;) {
      const next = queue.shift();
      if (next !== undefined) yield next;
      else if (ended) return;
      else
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
    }
  }
  return {
    items: items(),
    push: (item) => {
      queue.push(item);
      wake?.();
    },
    end: () => {
      ended = true;
      wake?.();
    },
  };
};

type Link = {
  readonly peer: Peer;
  readonly child: RpcChild;
  readonly controls: Channel<Control>;
  readonly closed: Promise<void>;
};

export type Peering = {
  /** Starts the child's peer before anything is written to the child; undefined without one. */
  readonly attach: (child: RpcChild, thread: ThreadContext) => Peer | undefined;
  /** Opens a turn's requests; the answer ends them when the turn ends. */
  readonly during: (io: TurnIo) => () => Promise<void>;
  /** Waits for every peer of a stopped child to be closed. */
  readonly close: () => Promise<void>;
};

const failure = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const peering = (
  make: ((io: PeerIo) => Peer) | undefined,
  tell: (event: HarnessEvent) => void,
  clock: Clock,
): Peering => {
  let current: Requests | undefined;
  let link: Link | undefined;
  let hide: readonly string[] = [];
  const closing: Promise<void>[] = [];
  // Between turns nobody can answer, so a request raised then is cancelled at once.
  const over = new AbortController();
  over.abort();
  const between = openRequests({
    emit: tell,
    controls: (async function* (): AsyncGenerator<Control> {})(),
    clock,
    ended: over.signal,
    hide: () => hide,
  });
  const attach = (child: RpcChild, thread: ThreadContext): Peer | undefined => {
    if (make === undefined) return undefined;
    hide = thread.hide;
    const ended = new AbortController();
    const controls = channel<Control>();
    const peer = make({
      thread,
      ask: askOf(child),
      notify: (frame) => {
        child.send(frame);
      },
      tell,
      raise: (ask) => (current ?? between).raise(ask),
      controls: controls.items,
      ended: ended.signal,
    });
    // A peer that cannot answer leaves the harness waiting forever, so the child is ended.
    const failed = async (error: unknown): Promise<void> => {
      tell({ type: "notice", text: `the harness's request failed: ${failure(error)}` });
      await child.stop().catch((reason: unknown) => {
        tell({ type: "notice", text: `the harness did not stop cleanly: ${failure(reason)}` });
      });
    };
    const unlisten = child.listen((frame) => {
      let serving: Promise<Frame> | undefined;
      try {
        serving = peer.serve(frame);
      } catch (error) {
        void failed(error);
        return;
      }
      void serving?.then((reply) => child.send(reply), failed);
    });
    const closed = onChildEnd(child.child, async () => {
      unlisten();
      ended.abort();
      controls.end();
      await peer.close().catch((error: unknown) => {
        tell({
          type: "notice",
          text: `the harness's peer did not close cleanly: ${failure(error)}`,
        });
      });
    });
    closing.push(closed);
    link = { peer, child, controls, closed };
    return peer;
  };
  const during = (io: TurnIo): (() => Promise<void>) => {
    if (make === undefined) return () => Promise.resolve();
    const ended = new AbortController();
    const requests = openRequests({
      emit: io.emit,
      controls: io.controls,
      clock,
      ended: ended.signal,
      interrupted: () => io.interrupted,
      hide: () => hide,
    });
    current = requests;
    void (async () => {
      for await (const control of requests.others) {
        if (link?.child.alive() === true) link.controls.push(control);
        else
          await control.settle({ ok: false, code: "unsupported", message: "No harness reads it." });
      }
    })().catch((error: unknown) => {
      io.emit({ type: "notice", text: `a control was not passed on: ${failure(error)}` });
    });
    return async () => {
      ended.abort();
      current = undefined;
      // A child that died in the turn has its peer closed before the turn's outcome is said.
      if (link !== undefined && !link.child.alive()) await link.closed;
    };
  };
  const close = async (): Promise<void> => {
    await Promise.all(closing);
  };
  return { attach, during, close };
};
