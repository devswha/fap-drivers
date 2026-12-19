import type { Conversation } from "../../driver-kit/contract.ts";
import { endGroup, systemProcesses, type Processes } from "../process/group-ending.ts";
import type { EventLog } from "../events/events.ts";
import { endedTurns } from "../events/transcript.ts";
import { now, readJson } from "../disk/files.ts";
import { turnFiles } from "../thread-store/slots.ts";
import type { TurnId } from "../primitives/ids.ts";
import type { Lifetime } from "./lifetime.ts";
import { earlierGenerations, identify, systemLiveness, type Liveness } from "../process/lock.ts";
import { freshReading } from "../process/process-identity.ts";
import { cancelCut } from "../requests/request-log.ts";
import { assertNever } from "../primitives/result.ts";
import type { ThreadRecord } from "../thread-store/store.ts";
import { runTurn } from "./turn.ts";
import {
  claimTurn,
  finishTurn,
  readTurns,
  takeOverClaim,
  type TurnRequest,
} from "../thread-store/turns.ts";

/** Finishes every queued turn with `error`, for a thread whose driver cannot be run. */
export const failQueued = async (threadDir: string, error: string): Promise<void> => {
  for (const state of (await readTurns(threadDir)).states) {
    if (state.status !== "queued") continue;
    if (!(await claimTurn(threadDir, state.request.turn_id))) continue;
    await finishTurn(threadDir, {
      turn_id: state.request.turn_id,
      status: "error",
      response: "",
      ended_at: now(),
      error,
    });
  }
};

/** How long recovery waits for a signalled orphan process group to exit before leaving the cut turn lost. */
export const ORPHAN_EXIT_MS = 2_000;
const ORPHAN_POLL_MS = 25;

const defaultSleep = (ms: number): Promise<void> => Bun.sleep(ms);

// A runner that died leaves its harness running. Its group is ended and waited on up to ORPHAN_EXIT_MS
// before a new child starts, so recovery runs uniformly whether the orphan exited before takeover or
// was ended at takeover. An unidentifiable pid is left alone and counted as possibly running.
// The group is ended through endGroup: a harness that exits between the look and the signal is not
// yet reaped, and macOS refuses to signal its group then, which never ends the caller's turn.
const endChild = async (
  pid: number,
  startedAt: string | undefined,
  liveness: Liveness,
  sleep: (ms: number) => Promise<void>,
  processes: Processes,
): Promise<boolean> => {
  const identity = await freshReading(() => identify(pid, startedAt, liveness));
  switch (identity) {
    case "gone":
      return false;
    case "unknown":
      return true;
    case "same": {
      await endGroup(pid, "SIGKILL", processes);
      const deadline = liveness.now() + ORPHAN_EXIT_MS;
      while (liveness.now() < deadline) {
        if ((await freshReading(() => identify(pid, startedAt, liveness))) === "gone") return false;
        await sleep(ORPHAN_POLL_MS);
      }
      return (await freshReading(() => identify(pid, startedAt, liveness))) !== "gone";
    }
    default:
      return assertNever(identity);
  }
};

// Every earlier generation is looked at, not only the one before: a runner that died right
// after taking the lock recorded no child, and the harness of the one before it still runs.
// Answers whether any such child may still be running after ending and waiting up to ORPHAN_EXIT_MS.
export const endOrphan = async (
  threadDir: string,
  generation: number,
  liveness: Liveness = systemLiveness,
  sleep: (ms: number) => Promise<void> = defaultSleep,
  processes: Processes = systemProcesses,
): Promise<boolean> => {
  let running = false;
  for (const earlier of await earlierGenerations(threadDir, generation)) {
    if (earlier.child_pid === undefined) continue;
    if (await endChild(earlier.child_pid, earlier.child_started_at, liveness, sleep, processes))
      running = true;
  }
  return running;
};

export type Recovery = {
  readonly lifetime: Lifetime;
  readonly conversation: Conversation;
  readonly record: ThreadRecord;
  readonly json_schema: unknown;
  /** An earlier runner's harness could not be ended or verified gone before takeover. */
  readonly orphan_alive: boolean;
  /** The thread's surface attaches to a shared server, so its child was only a bridge. */
  readonly shared_server: boolean;
};

// A claimed turn without a result was cut off with whoever claimed it. It is picked by its
// files and not by its status, which reads `running` or `lost` by whether a lock is live.
const cutTurns = async (threadDir: string): Promise<TurnRequest[]> =>
  (await readTurns(threadDir)).states
    .filter(
      (state) =>
        state.result === undefined && (state.status === "running" || state.status === "lost"),
    )
    .map((state) => state.request);

// A result is written before its `turn_ended` event, so a runner that died between the two left
// a finished turn a follower of the events never hears about. Every such turn gets its one
// event here; a turn that already has it is skipped, so a second pass appends nothing.
export const announceEnded = async (threadDir: string, log: EventLog): Promise<void> => {
  const ended = await endedTurns(threadDir);
  for (const { result } of (await readTurns(threadDir)).states) {
    if (result === undefined || ended.has(result.turn_id)) continue;
    const { status, response, error } = result;
    log.end(result.turn_id, {
      kind: "turn_ended",
      status,
      response,
      ...(error === undefined ? {} : { error }),
    });
  }
};

// Until this is written `lost` is only how the turn reads while no runner lives; a result file
// is what a caller waiting on the turn is woken by.
const lose = async (threadDir: string, log: EventLog, turn_id: TurnId): Promise<void> => {
  await cancelCut(threadDir, log, turn_id);
  await finishTurn(threadDir, { turn_id, status: "lost", response: "", ended_at: now() });
  log.append(turn_id, { kind: "turn_ended", status: "lost", response: "" });
};

/** For a runner that cannot work its thread: every turn cut off before it ends `lost`. */
export const loseClaimed = async (threadDir: string, log: EventLog): Promise<void> => {
  for (const { turn_id } of await cutTurns(threadDir)) await lose(threadDir, log, turn_id);
};

// The driver may finish a cut turn from what its harness recorded; otherwise it ends `lost`. A
// harness that could not be verified gone may still be writing, so its record is never trusted. On a
// shared-server surface the orphan was only a bridge (endOrphan has ended it) and the server
// holds the turn's truth, so the surface recovers it whatever the bridge was doing.
export const recoverClaimed = async (recovery: Recovery): Promise<void> => {
  const { lifetime, conversation } = recovery;
  for (const request of await cutTurns(lifetime.threadDir)) {
    const { recover } = conversation;
    const claim = await readJson(turnFiles(lifetime.threadDir, request.turn_id).claim);
    // A reducer may concatenate individually safe deltas into the old value. The claim covers
    // turns posted by a plain client but run by a protected child, too.
    // Absence is not false: an older runner did not record its own inherited protection.
    const safeReplay = request.env === undefined && claim?.["protected_output"] === false;
    if (recover !== undefined && safeReplay && (recovery.shared_server || !recovery.orphan_alive)) {
      await cancelCut(lifetime.threadDir, lifetime.log, request.turn_id);
      await takeOverClaim(lifetime.threadDir, request.turn_id);
      await runTurn({ ...recovery, request }, recover);
      continue;
    }
    await lose(lifetime.threadDir, lifetime.log, request.turn_id);
  }
};
