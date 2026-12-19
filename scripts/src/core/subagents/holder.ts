import { isThreadId, type TurnId } from "../primitives/ids.ts";
import { readRecord, threadPath, type ThreadRecord } from "../thread-store/store.ts";
import { readTurns } from "../thread-store/turns.ts";

// Only the root runner consumes controls. The child turn may outlive the parent
// turn that announced it, so address the runner's current turn, not the link's.
export const controlHolder = async (stateDir: string, record: ThreadRecord, turn: TurnId) => {
  if (!record.subagent) return { dir: threadPath(stateDir, record.thread), turn };
  const seen = new Set<string>();
  let current = record;
  while (current.subagent) {
    seen.add(current.thread);
    const id = current.subagent.parent_thread;
    if (!isThreadId(id) || seen.has(id)) return undefined;
    const parent = await readRecord(threadPath(stateDir, id));
    if (parent?.thread !== id) return undefined;
    current = parent;
  }
  const dir = threadPath(stateDir, current.thread);
  const turns = await readTurns(dir);
  const running = turns.live ? turns.states.find((state) => state.status === "running") : undefined;
  return running && { dir, turn: running.request.turn_id };
};
