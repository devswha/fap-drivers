import type { HarnessEvent, SessionRef, ThreadContext } from "./contract.ts";
import { answerFrames, type Clock } from "./rpc-answers.ts";
import type { RpcChild } from "./rpc-child.ts";
import { askOf, exitText } from "./rpc-follow.ts";
import { openUnlessInterrupted, untilInterrupted } from "./rpc-open.ts";
import { StartRefused, type Frame, type Peer, type RpcSpec } from "./specs.ts";

// How a started child comes to serve a thread: it says it is ready (or refuses), answers what it
// asks while starting, and opens the session; an interrupt during the open closes it again.

/** How long a close waits for the harness to end its session before the child is stopped. */
export const CLOSING_MS = 5_000;

// A harness that never answers its close must not hold the thread: the child is stopped anyway.
export const closingWithin = async (closing: Promise<void>, clock: Clock): Promise<void> => {
  const waited = new AbortController();
  try {
    await Promise.race([closing, clock.sleep(CLOSING_MS, waited.signal)]);
  } finally {
    waited.abort();
  }
};

type Readiness = { readonly frame: Frame } | { readonly refused: string };

/** How a start ended: the session the child named, a refusal to discard it for, or its exit. */
export type Handshake =
  | { readonly kind: "ready"; readonly ref: SessionRef | undefined }
  | { readonly kind: "refused"; readonly why: string; readonly refused?: StartRefused }
  | { readonly kind: "exited"; readonly error: string };

export const handshake = async <State>(
  spec: RpcSpec<State>,
  clock: Clock,
  started: RpcChild,
  launched: ThreadContext,
  peer: Peer | undefined,
  tell: (event: HarnessEvent) => void,
  interrupted: AbortSignal,
): Promise<Handshake> => {
  const refusedWith = (why: string, refused?: StartRefused): Handshake => ({
    kind: "refused",
    why,
    ...(refused === undefined ? {} : { refused }),
  });
  const answering =
    spec.answer === undefined ? undefined : answerFrames(spec.answer, started, tell, clock);
  const ready = spec.ready(Bun.randomUUIDv7(), launched);
  const seen = started.expect((frame): Readiness | undefined => {
    const read = ready.read(frame);
    if (read === true) return { frame };
    return typeof read === "string" ? { refused: read } : undefined;
  });
  if (ready.probe !== undefined) started.send(ready.probe);
  const readyOrStalled = answering === undefined ? seen : Promise.race([seen, answering.stalled]);
  const first = await untilInterrupted(readyOrStalled, interrupted);
  if (interrupted.aborted)
    return refusedWith("the turn was interrupted before the harness was ready");
  if (typeof first === "string") {
    return refusedWith(
      `the harness waits while starting for an answer it reads only once started (${first})`,
    );
  }
  if (first === undefined)
    return { kind: "exited", error: await exitText(started, "before it was ready") };
  if ("refused" in first) return refusedWith(`the harness refused to start: ${first.refused}`);
  answering?.ready();
  const notify = (frame: Frame): void => {
    started.send(frame);
  };
  const opened = await openUnlessInterrupted(
    spec.opened?.(askOf(started), launched, notify, peer, first.frame),
    interrupted,
  );
  if (opened.kind === "interrupted") {
    if (spec.closing !== undefined)
      await closingWithin(spec.closing(askOf(started), notify, undefined), clock);
    return refusedWith("the turn was interrupted while the harness was starting");
  }
  if (opened.kind === "failed") {
    const { error } = opened;
    if (!(error instanceof Error)) throw error;
    return refusedWith(error.message, error instanceof StartRefused ? error : undefined);
  }
  return { kind: "ready", ref: opened.ref };
};
