import { Refusal } from "../core/primitives/result.ts";
import type { SessionRef, ThreadContext } from "./contract.ts";

/**
 * The fork hook of a harness that forks when it launches (`--fork-session`, `exec fork`, `--fork`):
 * the copy's ref names the source's session marked `fork`, and its first launch makes the copy.
 */
export const forkAtLaunch =
  (harness: string) =>
  (source: ThreadContext): Promise<SessionRef> => {
    if (source.session === undefined) {
      return Promise.reject(
        new Refusal("unsupported", `The source thread has no ${harness} session to fork yet.`, {
          next_action: "Fork once the source thread's first turn has started.",
        }),
      );
    }
    return Promise.resolve({ ...source.session, fork: true });
  };
