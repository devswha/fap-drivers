// What a reader sees of a thread's work: queued and claimed turns, an unsettled steer, live
// writers, and a runner started for work nobody is running.
import { dirname, join } from "node:path";
import { type Settings } from "../env-secrets/env.ts";
import { now } from "../disk/files.ts";
import { identify } from "../process/lock.ts";
import { oneReading } from "../process/process-identity.ts";
import { readTurns, type Turns } from "../thread-store/turns.ts";
import {
  asWriter,
  otherWriters,
  selectionDir,
  workSequence,
  writersDir,
} from "../process/writers.ts";
import { ledgerPath, sequence, StaleObservation } from "../process/writer-ledger.ts";
import { claimSeat } from "../process/seat.ts";
import { ensureRunner } from "./launch.ts";

// Work a runner owes the thread: an unsettled steer, a queued turn, a claimed turn whose runner
// died, or a child of a dead runner that is still alive (its output would land after idle).
const owed = async (turns: Turns): Promise<boolean> => {
  if (turns.steers.some((slot) => slot.outcome === undefined)) return true;
  const lost = (state: Turns["states"][number]) =>
    state.status === "lost" && state.result === undefined;
  if (turns.states.some((state) => state.status === "queued" || lost(state))) return true;
  const child = turns.live ? undefined : turns.lock?.child_pid;
  return (
    child !== undefined &&
    turns.lock?.released_at === undefined &&
    (await identify(child, turns.lock?.child_started_at)) !== "gone"
  );
};

/** What can change `observeWork`'s answer: a wait on it watches these, never one of them alone. */
export const workPaths = (threadDir: string): string[] => [
  threadDir,
  join(threadDir, "turns"),
  writersDir(threadDir),
  ledgerPath(threadDir),
  dirname(ledgerPath(threadDir)),
];

const unseated = (lock: Turns["lock"]) =>
  lock !== undefined &&
  lock.pid === undefined &&
  lock.released_at === undefined &&
  lock.seat === undefined;

// One reading of the thread's turns and writers; each process it names is identified once.
const readWork = (settings: Settings, threadDir: string) =>
  oneReading(async () => {
    const turns = await readTurns(threadDir);
    if (!turns.live && ((await owed(turns)) || unseated(turns.lock)))
      return { turns, recover: true, active: true };
    const active =
      turns.live ||
      (await otherWriters(threadDir)) ||
      (await otherWriters(selectionDir(settings.stateDir)));
    return { turns, recover: false, active };
  });

/**
 * What a reader of the thread sees: its turns, its unsettled steer, and whether it is active. A
 * thread with owed work and no live runner gets one, started by this reader as a writer that
 * looks again once it holds its marker (another reader may have served it meanwhile). Active
 * means a live runner, owed work, or another live writer (the completion barrier, writers.ts).
 */
export const observeWork = async (settings: Settings, threadDir: string) => {
  for (;;) {
    const observed = workSequence(threadDir);
    const seq = sequence(threadDir);
    const { turns, recover, active } = await readWork(settings, threadDir);
    if (recover) {
      try {
        await asWriter(
          threadDir,
          async () => {
            const again = await readTurns(threadDir);
            if (again.live) return;
            if (await owed(again)) await ensureRunner(settings, threadDir);
            else if (again.lock && unseated(again.lock)) {
              // An expired reservation still has a seat a delayed terminal could take.
              // Occupy it permanently before publishing idle, under the admission arbiter.
              claimSeat(threadDir, again.lock.generation, { at: now(), released_at: now() });
            }
          },
          seq,
        );
      } catch (error) {
        if (!(error instanceof StaleObservation)) throw error;
      }
      // Re-read the handoff; never combine it with the snapshot that triggered recovery.
      continue;
    }
    if (workSequence(threadDir) !== observed) continue;
    return {
      states: turns.states,
      steer: turns.steers.find((slot) => slot.outcome === undefined),
      active,
      seq: observed,
    };
  }
};
