import type { HarnessEvent } from "../../driver-kit/contract.ts";
import type { Frame } from "../../driver-kit/specs.ts";
import type { AcpVersion } from "./capabilities.ts";
import { foldUpdate, newFold, updateOf } from "./updates.ts";
import { foldUpdateV2 } from "./updates-v2.ts";

// Adopting one of the agent's own sessions as a thread (thread_create({ session })): the first
// runner loads it, and the updates the load replays before its reply are the thread's history.
// They are folded into events like a turn's and told through the peer, so they reach the log
// before the first turn's own; `replay_complete` closes them.

export type Replayer = {
  /** Reads one frame of the child's while a replay runs. */
  readonly observe: (frame: Frame) => void;
  /** Starts folding the replay of `session`; the answer ends it with `replay_complete`. */
  readonly start: (session: string) => () => void;
};

// On v2 the agent ends its own replay with a `replay_complete` update, which the host keeps
// rather than adding one of its own.
export const replayer = (
  tell: (event: HarnessEvent) => void,
  version: AcpVersion = "v1",
): Replayer => {
  let active: { readonly session: string; readonly fold: ReturnType<typeof newFold> } | undefined;
  let completed = false;
  return {
    observe: (frame) => {
      if (active === undefined) return;
      const update = updateOf(frame, active.session);
      if (update === undefined) return;
      const event =
        version === "v2" ? foldUpdateV2(update, active.fold) : foldUpdate(update, active.fold);
      if (event.kind === "replay_complete") completed = true;
      tell({ type: "vocabulary", event, replayed: true });
    },
    start: (session) => {
      active = { session, fold: newFold(`replay-${session}`) };
      completed = false;
      return () => {
        active = undefined;
        if (!completed) tell({ type: "vocabulary", event: { kind: "replay_complete" } });
      };
    },
  };
};
