import type {
  Conversation,
  Driver,
  HarnessEvent,
  SessionRef,
  ThreadContext,
  TurnInput,
  TurnIo,
  TurnOutcome,
} from "./contract.ts";
import { launchContext, mergeEnv } from "./frames.ts";
import { answerFrames, systemClock, type Clock } from "./rpc-answers.ts";
import { startRpcChild, type RpcChild } from "./rpc-child.ts";
import { askOf, exitText, failed, follow, type Turn } from "./rpc-follow.ts";
import { openUnlessInterrupted } from "./rpc-open.ts";
import { peering } from "./rpc-peer.ts";
import { StartRefused, type Frame, type RpcSpec } from "./specs.ts";

/** How long a close waits for the harness to end its session before the child is stopped. */
export const CLOSING_MS = 5_000;

// A harness that never answers its close must not hold the thread: the child is stopped anyway.
const closingWithin = async (closing: Promise<void>, clock: Clock): Promise<void> => {
  const waited = new AbortController();
  try {
    await Promise.race([closing, clock.sleep(CLOSING_MS, waited.signal)]);
  } finally {
    waited.abort();
  }
};

// A config change, like a model change, reaches the harness through a new child that applies it.
const configText = (input: TurnInput): string | undefined =>
  input.config === undefined ? undefined : JSON.stringify(input.config);

type Readiness = { readonly frame: Frame } | { readonly refused: string };
/** Why a child cannot serve the turn, and what kind of failure that is when the spec says so. */
type Unready = { readonly error: string; readonly kind?: string; readonly next_action?: string };

const open =
  <State>(spec: RpcSpec<State>, clock: Clock) =>
  (thread: ThreadContext): Conversation => {
    let ref: SessionRef | undefined = thread.session;
    let live: RpcChild | undefined;
    // The ref a new child named through `opened`, until the turn it serves stores it.
    let named: SessionRef | undefined;
    // What the child said between turns waits for the next turn's events.
    let emit: ((event: HarnessEvent) => void) | undefined;
    const held: HarnessEvent[] = [];
    const tell = (event: HarnessEvent): void => {
      if (emit === undefined) held.push(event);
      else emit(event);
    };
    const peers = peering(spec.peer, tell, clock);
    const discard = async (
      child: RpcChild,
      why: string,
      refused?: StartRefused,
    ): Promise<Unready> => {
      await child.stop();
      if (live === child) live = undefined;
      return {
        error: why,
        ...(refused === undefined ? {} : { kind: refused.kind }),
        ...(refused?.next_action === undefined ? {} : { next_action: refused.next_action }),
      };
    };

    // A setter must never be ignored by a child launched before it, so a turn with another model
    // or level gets a new child that resumes the session, unless the harness reads them per turn.
    const childFor = async (input: TurnInput, io: TurnIo): Promise<RpcChild | Unready> => {
      const stale =
        live !== undefined &&
        (!live.alive() ||
          (spec.live_reconfigure !== true &&
            (live.launched.model !== input.model ||
              live.launched.reasoning !== input.reasoning ||
              live.launched.config !== configText(input))));
      if (stale) await live?.stop();
      if (live !== undefined && !stale) return live;
      const launched = launchContext(thread, ref, input);
      const command = spec.command(launched, ref);
      const child = io.spawn({
        argv: [command.program ?? thread.binary, ...command.argv],
        cwd: thread.cwd,
        env: mergeEnv(thread.env, command.env),
        stdin: { kind: "pipe" },
        scope: "conversation",
        ...(spec.encoded === undefined ? {} : { encoded: spec.encoded }),
      });
      const started = startRpcChild(child, {
        model: input.model,
        reasoning: input.reasoning,
        config: configText(input),
      });
      live = started;
      const peer = peers.attach(started, launched);
      const answering =
        spec.answer === undefined ? undefined : answerFrames(spec.answer, started, tell, clock);
      const ready = spec.ready(Bun.randomUUIDv7(), launched);
      const seen = started.expect((frame): Readiness | undefined => {
        const read = ready.read(frame);
        if (read === true) return { frame };
        return typeof read === "string" ? { refused: read } : undefined;
      });
      if (ready.probe !== undefined) started.send(ready.probe);
      const first = await Promise.race([seen, answering?.stalled ?? seen]);
      if (typeof first === "string") {
        return discard(
          started,
          `the harness waits while starting for an answer it reads only once started (${first})`,
        );
      }
      if (first === undefined) return { error: await exitText(started, "before it was ready") };
      if ("refused" in first)
        return discard(started, `the harness refused to start: ${first.refused}`);
      answering?.ready();
      const notify = (frame: Frame): void => {
        started.send(frame);
      };
      const opened = await openUnlessInterrupted(
        spec.opened?.(askOf(started), launched, notify, peer, first.frame),
        io.interrupted,
      );
      if (opened.kind === "interrupted") {
        if (spec.closing !== undefined)
          await closingWithin(spec.closing(askOf(started), notify, undefined), clock);
        return discard(started, "the turn was interrupted while the harness was starting");
      }
      if (opened.kind === "failed") {
        const { error } = opened;
        if (!(error instanceof Error)) throw error;
        return discard(started, error.message, error instanceof StartRefused ? error : undefined);
      }
      named = opened.ref;
      return started;
    };

    const ready = async (input: TurnInput, io: TurnIo): Promise<RpcChild | Unready> => {
      const got = await childFor(input, io);
      if ("error" in got) return got;
      if (named !== undefined) {
        ref = named;
        named = undefined;
        io.session(ref);
      }
      return got;
    };

    const turnOn = async (input: TurnInput, io: TurnIo): Promise<TurnOutcome> => {
      const got = await ready(input, io);
      if ("error" in got)
        return failed(got.error, io.interrupted.aborted, got.kind, got.next_action);
      if (io.interrupted.aborted) return { status: "interrupted", response: "" };
      const id = Bun.randomUUIDv7();
      const turn: Turn<State> = { state: spec.init(input, id, ref), ref };
      try {
        return await follow(spec, got, turn, io, id, async (settled) => {
          let prompt: ReturnType<typeof spec.prompt>;
          try {
            prompt = spec.prompt(input, id, turn.ref, turn.state);
          } catch (error) {
            // A spec refuses a turn it cannot send, before anything reaches the harness.
            if (error instanceof StartRefused) return failed(error.message, false, error.kind);
            throw error;
          }
          const acked = prompt.ack === undefined ? undefined : got.expect(prompt.ack);
          // The last turn is over: its terminals' held bytes go out before this turn's frames.
          got.child.turn?.();
          got.send(prompt.send);
          const answer = acked === undefined ? undefined : await Promise.race([acked, settled]);
          return typeof answer === "object"
            ? failed(`the harness rejected the prompt: ${answer.rejected}`, false)
            : undefined;
        });
      } finally {
        ref = turn.ref;
      }
    };

    // Frames the child writes while the spec looks the turn up are kept, so a turn that ends
    // between the harness's answer and the follow is still seen ending.
    const recoverOn = async (input: TurnInput, io: TurnIo): Promise<TurnOutcome | undefined> => {
      const recover = spec.recover;
      if (recover === undefined) return undefined;
      const got = await ready(input, io);
      if ("error" in got) return undefined;
      const buffered: Frame[] = [];
      const stop = got.listen((frame) => buffered.push(frame));
      const found = await recover(input, await io.recorded(), askOf(got)).catch(
        (error: unknown) => {
          stop();
          throw error;
        },
      );
      if (found?.kind !== "running") {
        stop();
        return found?.outcome;
      }
      const turn: Turn<State> = { state: found.state, ref };
      try {
        return await follow(
          spec,
          got,
          turn,
          io,
          Bun.randomUUIDv7(),
          () => Promise.resolve(undefined),
          () => {
            stop();
            return buffered;
          },
        );
      } finally {
        ref = turn.ref;
      }
    };

    const during =
      <T>(work: (input: TurnInput, io: TurnIo) => Promise<T>) =>
      async (input: TurnInput, io: TurnIo): Promise<T> => {
        emit = io.emit;
        for (const event of held.splice(0)) io.emit(event);
        const end = peers.during(io);
        try {
          return await work(input, io);
        } finally {
          await end();
          emit = undefined;
        }
      };

    return {
      run: during(turnOn),
      ...(spec.recover === undefined ? {} : { recover: during(recoverOn) }),
      close: async () => {
        const child = live;
        try {
          if (child !== undefined && child.alive() && spec.closing !== undefined)
            await closingWithin(
              spec.closing(askOf(child), (frame) => child.send(frame), ref),
              clock,
            );
        } finally {
          await child?.stop();
          live = undefined;
          await peers.close();
        }
      },
    };
  };

export const rpcDriver = <State>(spec: RpcSpec<State>, clock: Clock = systemClock): Driver => {
  const {
    command: _command,
    ready: _ready,
    opened: _opened,
    init: _init,
    prompt: _prompt,
    steer: _steer,
    abort: _abort,
    closing: _closing,
    answer: _answer,
    peer: _peer,
    reduce: _reduce,
    settled: _settled,
    finish: _finish,
    session: _session,
    recover: _recover,
    lastError: _lastError,
    stopped: _stopped,
    live_reconfigure: _live,
    ...identity
  } = spec;
  return { ...identity, open: open(spec, clock) };
};
