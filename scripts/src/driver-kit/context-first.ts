import type { Conversation, ThreadContext } from "./contract.ts";

// The thread's context goes in front of the first message of a conversation, for a harness that
// takes it only as prompt text: a resumed session already holds it.
export const contextFirst =
  (open: (thread: ThreadContext) => Conversation) =>
  (thread: ThreadContext): Conversation => {
    let first = thread.session === undefined && thread.context !== undefined;
    const conversation = open(thread);
    return {
      ...conversation,
      run: (turn, io) => {
        const message = first ? `${thread.context ?? ""}\n\n${turn.message}` : turn.message;
        return conversation.run({ ...turn, message }, io).then((outcome) => {
          // A turn that ended in error with no answer may never have reached the agent, so the
          // context goes out again with the next one; at worst the agent reads it twice.
          if (outcome.status !== "error" || outcome.response !== "") first = false;
          // A session the agent lost takes the next turn to a new one, which has none of it (code-yeongyu/fap-drivers#9).
          if (outcome.error_kind === "session_lost" && thread.adopted !== true)
            first = thread.context !== undefined;
          return outcome;
        });
      },
    };
  };
