import type { Conversation, SessionRef, ThreadContext, TurnIo } from "./contract.ts";

/** Gives the agent's session `ref` the title `title`; a throw is the agent's refusal. */
export type Titler = (ref: SessionRef, title: string) => Promise<void>;

// A name the caller gave the thread (`thread.title`: thread_create's `name`, or thread_rename)
// becomes the agent session's title once a turn of this runner succeeds there. The `info` event it
// is told in is what tells later runners the session already carries it. A refusal is a notice
// and never fails the turn; the title stays pending, so the next successful turn tries again.
export const titling =
  (
    agent: string,
    open: (thread: ThreadContext) => {
      readonly conversation: Conversation;
      readonly title: Titler;
    },
  ) =>
  (thread: ThreadContext): Conversation => {
    let pending = thread.title;
    let ref: SessionRef | undefined = thread.session;
    const { conversation, title } = open(thread);
    const tell = async (io: TurnIo): Promise<void> => {
      if (pending === undefined || ref === undefined) return;
      try {
        await title(ref, pending);
        io.emit({ type: "vocabulary", event: { kind: "info", title: pending } });
        pending = undefined;
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        io.emit({
          type: "notice",
          text: `The ${agent} session was not titled: ${why.slice(0, 300)}`,
        });
      }
    };
    return {
      ...conversation,
      run: async (turn, io) => {
        const seen: TurnIo = {
          ...io,
          session: (named) => {
            ref = named;
            io.session(named);
          },
        };
        const outcome = await conversation.run(turn, seen);
        if (outcome.status === "success") await tell(io);
        return outcome;
      },
    };
  };
