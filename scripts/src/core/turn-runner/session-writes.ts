import type { SessionRef } from "../../driver-kit/contract.ts";
import { unsafeSession } from "../redaction/publication.ts";
import { recordSessionAlias } from "../subagents/lineage.ts";
import { saveSession } from "../thread-store/store.ts";
import type { Lifetime } from "./lifetime.ts";

// The driver reports refs synchronously, but storage and alias updates must finish
// in order before another turn can own the same thread.
export const sessionWrites = (lifetime: Lifetime) => {
  let sealed = false;
  const failures: unknown[] = [];
  let sessions: Promise<void> = Promise.resolve();
  // A session ref is stored, named in the lineage and handed back on a resume: one holding a
  // handed value is none of these, and its turn fails naming the variable (a masked ref would
  // resume another session).
  let unsafe: string | undefined;
  const save = (ref: SessionRef): void => {
    if (sealed) return;
    const possible = unsafeSession(ref, lifetime.handed);
    if (possible !== undefined) {
      unsafe =
        possible.length > 0
          ? `a hidden handed value (${possible.join(", ")})`
          : "a hidden handed value";
      lifetime.sessionUnsafe = true;
      return;
    }
    sessions = sessions
      .then(() => saveSession(lifetime.threadDir, ref))
      .then(() => recordSessionAlias(lifetime.threadDir, ref.id, lifetime.machine))
      .catch((error: unknown) => {
        failures.push(error);
      });
  };
  return {
    save,
    unsafe: () => unsafe,
    seal: async () => {
      sealed = true;
      await sessions;
      return failures;
    },
  };
};
