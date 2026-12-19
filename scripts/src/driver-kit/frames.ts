import { parseJsonLine } from "../core/disk/files.ts";
import type { Env, HarnessEvent, SessionRef, ThreadContext, TurnIo } from "./contract.ts";
import type { Frame, Step } from "./specs.ts";

/** The driver's own variables over the thread's, with unset names left out. */
export const mergeEnv = (base: Env, extra: Env): Record<string, string> => {
  const merged: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries({ ...base, ...extra })) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
};

export const parseFrame = (line: string): Frame | undefined => parseJsonLine(line);

export type Reduce<State> = {
  readonly reduce: (state: State, frame: Frame) => Step<State>;
  readonly session: (state: State) => SessionRef | undefined;
};

// Folds one frame into the turn state, hands its events to the core, and reports a session ref
// the first time the frames name a new one.
export const applyFrame = <State>(
  spec: Reduce<State>,
  turn: { state: State; ref: SessionRef | undefined },
  frame: Frame,
  io: TurnIo,
): void => {
  const [state, events] = spec.reduce(turn.state, frame);
  turn.state = state;
  for (const event of events) io.emit(event);
  const ref = spec.session(state);
  if (ref !== undefined && (ref.id !== turn.ref?.id || ref.file !== turn.ref.file)) {
    turn.ref = ref;
    io.session(ref);
  }
};

/** The thread as the next launch sees it: the newest session ref and the turn's settings. */
export const launchContext = (
  thread: ThreadContext,
  ref: SessionRef | undefined,
  turn: {
    readonly model: string;
    readonly reasoning?: ThreadContext["reasoning"];
    readonly config?: ThreadContext["config"];
  },
): ThreadContext => {
  const { session: _old, reasoning: _level, config: _config, ...rest } = thread;
  return {
    ...rest,
    model: turn.model,
    ...(turn.reasoning === undefined ? {} : { reasoning: turn.reasoning }),
    ...(turn.config === undefined ? {} : { config: turn.config }),
    ...(ref === undefined ? {} : { session: ref }),
  };
};

export type { HarnessEvent };
