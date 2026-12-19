import { compareTurnIds, type TurnId } from "../primitives/ids.ts";
import { headed, type Prompt } from "../content/content.ts";
import type { ThreadRecord } from "../thread-store/store.ts";
import { readTurns, type TurnState } from "../thread-store/turns.ts";

// What the first message an agent really receives must carry: the skills line a create asked for
// (code-yeongyu/fap-drivers#6), sent again with a later message while no turn has reached the agent, and again after the
// agent lost the thread's session (code-yeongyu/fap-drivers#9), whose next turn runs in a new one.

export const SKILLS_LEAD = "Activate these skills first and follow them:";

export const skillsLine = (skills: readonly string[]): string =>
  `${SKILLS_LEAD} ${skills.join(", ")}.`;

export const withFirstHeader = (record: ThreadRecord, prompt: Prompt): Prompt => {
  // Records predating resolved skill paths only have names.
  const line = record.skill_line ?? (record.skills?.length ? skillsLine(record.skills) : undefined);
  const header = [record.preamble, line].filter((part) => part !== undefined).join("\n\n");
  return header === "" ? prompt : headed(header, prompt);
};

/** What an error_kind that names a session the agent no longer has is called. */
export const SESSION_LOST = "session_lost";

// A turn that ended in error with no answer may never have reached the agent (context-first.ts
// reads it the same way); one that never ran did not either.
const reached = (state: TurnState): boolean =>
  state.result !== undefined && !(state.status === "error" && state.result.response === "");

export type FirstMessage = {
  /** The skills line goes in front of this turn's message. */
  readonly resend: boolean;
  /** The last non-canceled turn found its session gone: this one runs in a new session. */
  readonly session_replaced: boolean;
};

/** What turn `turn` must carry, read from the turns that ended before it. */
export const firstMessage = async (
  threadDir: string,
  record: ThreadRecord,
  turn: TurnId,
): Promise<FirstMessage> => {
  const { states } = await readTurns(threadDir);
  const before = states.filter(
    (state) => compareTurnIds(state.request.turn_id, turn) < 0 && state.result !== undefined,
  );
  // The first turn's message carries the line from its create; an adopted session never gets it.
  let delivered = before.length === 0 || record.adopt === true;
  let lost = false;
  for (const state of before) {
    // A turn stopped before dispatch consumed neither the header nor a replacement notice.
    if (state.status === "canceled" || state.result?.undispatched) continue;
    lost = state.result?.error_kind === SESSION_LOST;
    if (lost) delivered = false;
    else if (reached(state)) delivered = true;
  }
  const replaced = lost && record.adopt !== true;
  return { resend: !delivered, session_replaced: replaced };
};
