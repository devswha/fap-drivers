import { signalGroup } from "../core/process/group-ending.ts";
import type {
  Conversation,
  Driver,
  SessionRef,
  ThreadContext,
  TurnInput,
  TurnIo,
  TurnOutcome,
} from "./contract.ts";
import { applyFrame, launchContext, mergeEnv, parseFrame } from "./frames.ts";
import type { PrintSpec } from "./specs.ts";

// One harness process per turn. Its stdout goes to the turn's raw.ndjson, which the core tails.
// An interrupt sends SIGINT to the harness's whole group; the core kills the group if the turn
// has not ended soon after, and whatever the harness leaves behind once it exits.
// The runner that started the harness died after the harness had exited, so the turn's whole
// stdout is in raw.ndjson. It is folded again without logging events (the dead runner logged
// what it had read), and only a fold that reaches the harness's last frame counts. The exit
// code of a process this runner did not start is not observable, so the result carries none.
const recoverFrom = async <State>(
  spec: PrintSpec<State>,
  turn: { state: State; ref: SessionRef | undefined },
  io: TurnIo,
): Promise<TurnOutcome | undefined> => {
  const { ended } = spec;
  if (ended === undefined) return undefined;
  const { lines, stderr } = await io.recorded();
  const quiet: TurnIo = { ...io, emit: () => undefined };
  for (const line of lines) {
    const frame = parseFrame(line);
    if (frame !== undefined) applyFrame(spec, turn, frame, quiet);
  }
  if (!ended(turn.state)) return undefined;
  const { exit_code: _unobserved, ...outcome } = spec.outcome(turn.state, 0, null, stderr);
  return { ...outcome, ...(turn.ref === undefined ? {} : { session_ref: turn.ref }) };
};

const open =
  <State>(spec: PrintSpec<State>) =>
  (thread: ThreadContext): Conversation => {
    let ref: SessionRef | undefined = thread.session;
    return {
      run: async (input, io): Promise<TurnOutcome> => {
        const context = launchContext(thread, ref, input);
        const command = spec.command(context, input, ref);
        const child = io.spawn({
          argv: [thread.binary, ...command.argv],
          cwd: thread.cwd,
          env: mergeEnv(thread.env, command.env),
          stdin:
            command.stdin === null ? { kind: "ignore" } : { kind: "text", text: command.stdin },
          scope: "turn",
        });
        const stop = (): void => {
          signalGroup(child.pid, "SIGINT");
        };
        if (io.interrupted.aborted) stop();
        else io.interrupted.addEventListener("abort", stop, { once: true });
        const turn = { state: spec.init(input), ref };
        for await (const line of child.lines) {
          const frame = parseFrame(line);
          if (frame !== undefined) applyFrame(spec, turn, frame, io);
        }
        const exit = await child.exited;
        io.interrupted.removeEventListener("abort", stop);
        ref = turn.ref;
        const outcome = spec.outcome(turn.state, exit.code, exit.signal, await child.stderr());
        return {
          ...outcome,
          ...(io.interrupted.aborted ? { status: "interrupted" } : {}),
          ...(ref === undefined ? {} : { session_ref: ref }),
        };
      },
      recover: async (input: TurnInput, io: TurnIo) => {
        const turn = { state: spec.init(input), ref };
        const outcome = await recoverFrom(spec, turn, io);
        if (outcome !== undefined) ref = turn.ref;
        return outcome;
      },
      close: () => Promise.resolve(),
    };
  };

export const printDriver = <State>(spec: PrintSpec<State>): Driver => {
  const {
    init: _init,
    ended: _ended,
    command: _command,
    reduce: _reduce,
    session: _session,
    outcome: _outcome,
    ...identity
  } = spec;
  return { ...identity, open: open(spec) };
};
