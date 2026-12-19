import { headed } from "../core/content/content.ts";
import type { Conversation, ThreadContext, TurnInput, TurnOutcome } from "./contract.ts";

// A resumed session already holds the paragraph. Keep it pending through a
// pre-dispatch interruption or an error with no evidence of an answer.
export const firstContext = (thread: ThreadContext) => {
  let pending = thread.session === undefined ? thread.context : undefined;
  return {
    prepare: (turn: TurnInput): TurnInput =>
      pending === undefined ? turn : { ...turn, ...headed(pending, turn) },
    observe: (outcome: TurnOutcome): void => {
      if (!outcome.undispatched && (outcome.status !== "error" || outcome.response !== ""))
        pending = undefined;
      if (outcome.error_kind === "session_lost" && thread.adopted !== true)
        pending = thread.context;
    },
  };
};

export const contextFirst =
  (open: (thread: ThreadContext) => Conversation) =>
  (thread: ThreadContext): Conversation => {
    const context = firstContext(thread);
    const conversation = open(thread);
    return {
      ...conversation,
      run: async (turn, io) => {
        const outcome = await conversation.run(context.prepare(turn), io);
        context.observe(outcome);
        return outcome;
      },
    };
  };
