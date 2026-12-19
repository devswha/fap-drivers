import type { Ask } from "../../driver-kit/specs.ts";
import type { Titler } from "../../driver-kit/titling.ts";
import { request } from "./wire.ts";

// Codex names a thread as soon as thread/start or thread/resume has answered, before any turn,
// so the opening sets the name (`name`) on the link the turn then runs on; a rename reaches the
// next runner's opening the same way. `title` reports what the server answered once the turn
// succeeds (driver-kit/titling.ts), so a refusal becomes a notice and never fails the turn.
export type Naming = {
  readonly name: (ask: Ask, thread_id: string) => Promise<void>;
  readonly title: Titler;
};

export const naming = (title: string | undefined): Naming => {
  let refused: string | undefined = "the codex thread was never opened";
  return {
    name: async (ask, thread_id) => {
      if (title === undefined) return;
      try {
        await request(ask, "thread/name/set", { threadId: thread_id, name: title });
        refused = undefined;
      } catch (error) {
        refused = error instanceof Error ? error.message : String(error);
      }
    },
    title: async () => {
      if (refused !== undefined) throw new Error(refused);
    },
  };
};
