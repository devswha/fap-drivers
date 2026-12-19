import type { SessionRef, TurnIo, TurnOutcome } from "./contract.ts";
import { applyFrame } from "./frames.ts";
import type { RpcChild } from "./rpc-child.ts";
import type { Ask, Frame, RpcSpec } from "./specs.ts";

// One turn of a long-lived harness: its frames folded until the spec calls it settled, the steers
// offered while it runs, and an interrupt sent once the harness can take it.

export type Turn<State> = { state: State; ref: SessionRef | undefined };

export const failed = (
  error: string,
  aborted: boolean,
  kind?: string,
  next_action?: string,
): TurnOutcome => ({
  status: aborted ? "interrupted" : "error",
  response: "",
  ...(aborted
    ? {}
    : {
        error,
        ...(kind === undefined ? {} : { error_kind: kind }),
        ...(next_action === undefined ? {} : { next_action }),
      }),
});

export const exitText = async (live: RpcChild, what: string): Promise<string> => {
  const exit = await live.child.exited;
  const stderr = (await live.child.stderr()).trim();
  const how = exit.signal === null ? `code ${exit.code}` : `signal ${exit.signal}`;
  return `the harness exited with ${how} ${what}${stderr === "" ? "" : `: ${stderr}`}`;
};

// What the spec learned of the session during the turn (an ACP session's cost) is kept on the
// child's ref; a ref naming another session is not the child's and changes nothing.
const refAfter = (held: SessionRef, told: SessionRef | undefined): SessionRef =>
  told === undefined || told.id !== held.id ? held : { ...held, ...told };

export const askOf =
  (live: RpcChild): Ask =>
  async (make) => {
    const query = make(Bun.randomUUIDv7());
    const reply = live.expect((frame) => (query.match(frame) ? frame : undefined));
    live.send(query.send);
    const frame = await reply;
    if (frame === undefined) throw new Error(await exitText(live, "before it answered"));
    return frame;
  };

// Steers go to the harness while the turn runs. Each one is answered by the harness's ack, or
// queued as the next turn when the harness declines it or the driver has no steer frame.
// `running` answers the turn itself, so a stateless driver's undefined state still counts as live.
const forwardSteers = async <State>(
  spec: RpcSpec<State>,
  live: RpcChild,
  io: TurnIo,
  running: () => Turn<State> | undefined,
) => {
  for await (const offer of io.steers) {
    const turn = running();
    const exchange =
      turn === undefined
        ? undefined
        : spec.steer?.(
            {
              id: offer.id,
              text: offer.text,
              ...(offer.content === undefined ? {} : { content: offer.content }),
            },
            turn.state,
          );
    if (exchange === undefined) {
      offer.refuse();
      continue;
    }
    const { ack } = exchange;
    const reply = ack === undefined ? undefined : live.expect(ack);
    if (!live.send(exchange.send)) {
      offer.refuse();
      continue;
    }
    if (reply === undefined) offer.ack();
    else
      void reply.then((answer) => {
        if (answer === "applied") offer.ack();
        if (answer === "not_applied") offer.refuse();
      });
  }
};

/**
 * Folds the child's frames into the turn until the spec calls it settled, then asks for the
 * outcome. `prior` hands over frames that arrived before this call; it is called right after the
 * listener is in place, so nothing falls between the two. `start` writes
 * whatever begins the turn once the frames are being listened to, and answers an outcome only
 * when the turn ends before it settles. An interrupt is held until the spec can name the turn.
 */
export const follow = async <State>(
  spec: RpcSpec<State>,
  got: RpcChild,
  turn: Turn<State>,
  io: TurnIo,
  id: string,
  start: (settled: Promise<"settled">) => Promise<TurnOutcome | undefined>,
  prior: () => readonly Frame[] = () => [],
): Promise<TurnOutcome> => {
  const settled = Promise.withResolvers<"settled">();
  let aborting = false;
  const tryAbort = (): void => {
    if (!aborting) return;
    const frame = spec.abort(id, turn.ref, turn.state);
    if (frame === undefined) return;
    aborting = false;
    got.send(frame);
  };
  const take = (frame: Frame): void => {
    try {
      applyFrame(spec, turn, frame, io);
      tryAbort();
      if (spec.settled(turn.state, frame)) settled.resolve("settled");
    } catch (error) {
      settled.reject(error);
    }
  };
  const unlisten = got.listen(take);
  for (const frame of prior()) take(frame);
  const abort = (): void => {
    aborting = true;
    tryAbort();
  };
  if (io.interrupted.aborted) abort();
  else io.interrupted.addEventListener("abort", abort, { once: true });
  let running = true;
  void forwardSteers(spec, got, io, () => (running ? turn : undefined)).catch((error: unknown) => {
    io.emit({ type: "notice", text: `steer forwarding failed: ${String(error)}` });
  });
  try {
    // Ended, not merely exited: the harness's last frames (its error text) may still be unread
    // when its process is reaped, and the turn's end is judged from them. An expect that picks
    // nothing resolves exactly then.
    const exited = got.expect(() => undefined).then(() => "exited" as const);
    const early = await start(settled.promise);
    if (early !== undefined) return early;
    if ((await Promise.race([settled.promise, exited])) === "exited") {
      const exit = await exitText(got, "before the turn settled");
      const told = spec.lastError?.(turn.state);
      // An interrupt still waiting to be sent never reached the harness, and one the harness did
      // not confirm may not have stopped it; either way the turn's end is unknown.
      const confirmed = spec.stopped === undefined ? !aborting : spec.stopped(turn.state);
      const stopped = io.interrupted.aborted && confirmed;
      const unknown =
        io.interrupted.aborted && !confirmed
          ? `; the interrupt was ${aborting ? "never sent" : "not confirmed"}, so the turn's end is unknown`
          : "";
      return failed(`${told === undefined ? exit : `${told} (${exit})`}${unknown}`, stopped);
    }
    // The turn is over: what a terminal's masking still holds is folded into it before it closes.
    await got.flush();
    const outcome = await spec.finish(turn.state, askOf(got));
    return {
      ...outcome,
      ...(io.interrupted.aborted && (spec.stopped?.(turn.state) ?? true)
        ? { status: "interrupted" }
        : {}),
      ...(turn.ref === undefined ? {} : { session_ref: refAfter(turn.ref, outcome.session_ref) }),
    };
  } finally {
    running = false;
    unlisten();
    io.interrupted.removeEventListener("abort", abort);
  }
};
