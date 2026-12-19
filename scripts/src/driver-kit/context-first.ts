import { headed } from "../core/content/content.ts";
import type { Conversation, ThreadContext } from "./contract.ts";

// The thread's context goes in front of the first message of a conversation, for a harness that
// takes it only as prompt text: a resumed session already holds it.
export const contextFirst =
  (open: (thread: ThreadContext) => Conversation) =>
  (thread: ThreadContext): Conversation => {
    let pending = thread.session === undefined ? thread.context : undefined;
    const conversation = open(thread);
    return {
      ...conversation,
      run: (turn, io) => {
        const input = pending === undefined ? turn : { ...turn, ...headed(pending, turn) };
        return conversation.run(input, io).then((outcome) => {
          // A turn that ended in error with no answer may never have reached the agent, so the
          // context goes out again with the next one; at worst the agent reads it twice.
          if (!outcome.undispatched && (outcome.status !== "error" || outcome.response !== ""))
            pending = undefined;
          // A session the agent lost takes the next turn to a new one, which has none of it (code-yeongyu/fap-drivers#9).
          if (outcome.error_kind === "session_lost" && thread.adopted !== true)
            pending = thread.context;
          return outcome;
        });
      },
    };
  };
