import type { FollowOptions } from "../core/calls/follow.ts";
import { atOrAfterTurn } from "../core/primitives/ids.ts";
import type { Delivered } from "./link.ts";
import type { Phase } from "./outcome.ts";

// When a subscription its route lost goes on, the same on every route (the pipe route's
// subscribe.ts, the per-call route's exec-stream.ts): from where, and after what pause, or not at
// all.

/** How many redials in a row a subscription gets with no new value between them. */
const REDIALS = 5;
const PAUSE_MS = 1_000;
/** The pause before the last redial of a run, the longest one waits. */
const LONGEST_MS = PAUSE_MS * 2 ** (REDIALS - 2);

// Where a subscription its route lost goes on: from the `seq` after the last value it handed over,
// or, before any, from the start it was asked for. A start that depends on when it is asked, sent
// and never answered, is unknown (`cursor_unknown`); a redial lost before its own start ends the
// subscription (`lost`), and so does a loss after REDIALS redials in a row.
const resumeAfter = (
  asked: FollowOptions,
  from: number | undefined,
  phase: Phase,
  resuming: boolean,
  run: number,
): FollowOptions | "lost" | "cursor_unknown" => {
  const replayable =
    asked.from_seq !== undefined || asked.from_turn !== undefined || asked.replay === true;
  if (from === undefined && phase === "unanswered" && !replayable) return "cursor_unknown";
  if (resuming || run >= REDIALS) return "lost";
  if (from === undefined) return asked;
  const until = asked.until_idle === undefined ? {} : { until_idle: asked.until_idle };
  const vocabulary = asked.vocabulary === undefined ? {} : { vocabulary: asked.vocabulary };
  return { ...until, ...vocabulary, from_seq: from + 1 };
};

/**
 * One subscription's redials. A redial that heard its own start goes on as the subscription; one
 * that brought a new value ends the run of redials in a row, and so does one that stayed up longer
 * than the longest pause, by `now`, the link's clock. The first redial of a run goes at once, each
 * later one after twice the pause of the one before, from one second, so a route that keeps losing
 * a subscription is not dialled in a loop, and one lost only that seldom is never given up on.
 */
export const redials = (asked: FollowOptions, now: () => number) => {
  let resuming = false;
  let run = 0;
  // When the route last brought a start: the subscription has been up since then.
  let up: number | undefined;
  return {
    // A redial or short read asks by sequence. Keep the original turn floor here:
    // an older turn can still emit after the cursor. Such frames are not progress.
    heard: (value: Delivered): boolean => {
      if (
        asked.from_seq === undefined &&
        asked.from_turn !== undefined &&
        "turn_id" in value &&
        !atOrAfterTurn(value.turn_id, asked.from_turn)
      )
        return false;
      if (value.kind === "cursor") {
        resuming = false;
        up = now();
      } else run = 0;
      return true;
    },
    /** Where the subscription goes on from after a loss, and the pause before that redial. */
    lost: (from: number | undefined, phase: Phase) => {
      if (up !== undefined && now() - up > LONGEST_MS) run = 0;
      const next = resumeAfter(asked, from, phase, resuming, run);
      if (next === "lost" || next === "cursor_unknown") return next;
      resuming = true;
      run += 1;
      return { options: next, pause_ms: run === 1 ? 0 : PAUSE_MS * 2 ** (run - 2) };
    },
  };
};
