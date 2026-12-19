import type { Driver, Surface } from "../driver/contract.ts";
import { hiddenValues } from "./mcp-servers.ts";
import { presetCeilingRefusal, readCeilings } from "./access.ts";
import { systemChecks } from "./check-exec.ts";
import { pinnedSurface } from "./drivers.ts";
import { harnessBinary, resolveSettings } from "./env.ts";
import { checkOf, lacking, turnRefusal } from "./env-check.ts";
import { openEventLog } from "./events.ts";
import { now } from "./files.ts";
import { failSteers, settleSteers } from "./inbox.ts";
import { AWAIT_SPAWN, spawnRecorded } from "./launch.ts";
import {
  KILL_AFTER_MS,
  killChildren,
  lockWriter,
  runnerHolds,
  type Lifetime,
  type RunnerOptions,
} from "./lifetime.ts";
import { sequence, StaleObservation } from "./writer-ledger.ts";
import { readLock, admitRunner, claimLock, processStart, type RunnerLock } from "./lock.ts";
import { announceEnded, endOrphan, failQueued, loseClaimed, recoverClaimed } from "./recover.ts";
import { maskText } from "./redact.ts";
import { Refusal } from "./result.ts";
import { runnerInput } from "./runner-input.ts";
import { asWriter } from "./writers.ts";
import { readRecord, type ThreadRecord } from "./store.ts";
import { threadContext } from "./context.ts";
import { runTurn } from "./turn.ts";
import { withPublication } from "./publication.ts";
import { letGo, markWaiting, someoneWaits, unmarkWaiting } from "./waiters.ts";
import {
  cancelTurn,
  claimTurn,
  finishCanceled,
  finishTurn,
  readTurns,
  type TurnRequest,
} from "./turns.ts";

export type { RunnerOptions } from "./lifetime.ts";

const nextQueued = async (threadDir: string, model: string): Promise<TurnRequest | undefined> => {
  await settleSteers(threadDir, model);
  return (await readTurns(threadDir)).states.find((state) => state.status === "queued")?.request;
};

// What a runner that cannot work the thread still owes an answer: a queued turn, or a steer
// nobody has settled.
const unanswered = async (threadDir: string): Promise<boolean> => {
  const turns = await readTurns(threadDir);
  return (
    turns.states.some((state) => state.status === "queued") ||
    turns.steers.some((steer) => steer.state === "pending" || steer.state === "dispatching")
  );
};

// A turn queued before the host's preset ceiling was lowered under its thread is refused as a send
// would be now: the ceilings are read afresh at every dequeue. A turn already running goes on.
const ceilingRefusal = async (
  record: ThreadRecord,
  request: TurnRequest,
): Promise<string | undefined> => {
  const refusal = presetCeilingRefusal(await readCeilings(resolveSettings()), {
    preset: record.permission_preset,
    extra_args: record.extra_args,
    checks: record.checks,
    env: Object.keys(request.env?.hashes ?? {}),
  });
  return refusal === undefined ? undefined : `${refusal.body.code}: ${refusal.message}`;
};

type Seat = { readonly generation: number; readonly lock: RunnerLock };

// The seated runner attests to what it received, not what the launcher intended to send.
const seat = async (threadDir: string, options: RunnerOptions): Promise<Seat | undefined> => {
  const { generation } = options;
  const env = checkOf(options.handed ?? {});
  const mine: RunnerLock = {
    at: now(),
    pid: process.pid,
    ...(await processStart(process.pid).then((started_at) =>
      started_at === undefined ? {} : { started_at },
    )),
    ...(env === undefined ? {} : { env }),
  };
  if (generation !== undefined) {
    return (await admitRunner(threadDir, generation, mine))
      ? { generation, lock: mine }
      : undefined;
  }
  const claim = await claimLock(threadDir, mine);
  return claim.kind === "won" && (await admitRunner(threadDir, claim.generation, mine))
    ? { generation: claim.generation, lock: mine }
    : undefined;
};

type Loaded =
  | { readonly driver: Driver; readonly surface: Surface; readonly binary: string }
  | { readonly error: string };

// The runner opens the thread's recorded surface, never the driver's own fields.
const loadDriver = async (record: ThreadRecord, options: RunnerOptions): Promise<Loaded> => {
  const pinned = await pinnedSurface(record, options.builtin_dir);
  if (!("driver" in pinned)) return { error: `driver_changed: ${pinned.reason}` };
  try {
    return {
      ...pinned,
      binary: harnessBinary(resolveSettings(), pinned.driver, record.binary),
    };
  } catch (error) {
    if (error instanceof Refusal) return { error: `${error.body.code}: ${error.message}` };
    throw error;
  }
};

// The handoff every exit ends with. The lock is released before the last look at the thread: a
// sender that queued a turn or published a steer after that look finds no live lock and starts a
// runner of its own, and one that did so before it is served here, by taking the lock again.
// The whole handoff runs as a writer (writers.ts): between the release and the retake no reader
// sees the thread idle, so a retake never lands after an idle was answered. A runner that marked
// itself waiting (waiters.ts) does not give up when another runner took the thread first: it
// waits for that one to let go and tries again while anything is unanswered. A retake is seated
// like any start, so a sender handing values sees the retaking runner take them (handover.ts).
const handOff = async (
  threadDir: string,
  held: Seat,
  options: RunnerOptions,
  waiting: boolean,
): Promise<void> => {
  await options.after_release?.();
  while (await unanswered(threadDir)) {
    const lock = { ...held.lock, at: now() };
    const again = await claimLock(threadDir, lock);
    if (again.kind === "won") {
      if (waiting) await unmarkWaiting(threadDir, held.generation);
      if (await admitRunner(threadDir, again.generation, lock))
        await workSeat(threadDir, options, { generation: again.generation, lock });
      return;
    }
    if (!waiting) return;
    await letGo(threadDir);
  }
  if (waiting) await unmarkWaiting(threadDir, held.generation);
};

// One runner per thread works its queue in order and exits once it is empty, so no turn is ever
// left without one. A runner that cannot work the thread (its driver changed or is gone) still
// recovers what a dead runner left and answers for everything published to it before it lets go
// of the lock: that runner's harness is ended, the turn it was cut off in is written `lost`,
// every steer gets its receipt and every queued turn its result.
export const runThread = async (threadDir: string, options: RunnerOptions = {}): Promise<void> =>
  withPublication(
    options.handed ?? {},
    async () => {
      for (;;) {
        const seq = sequence(threadDir);
        if (options.generation !== undefined) {
          const current = await readLock(threadDir);
          if (
            current?.generation !== options.generation ||
            current.seat ||
            current.released_at ||
            current.pid !== undefined
          )
            return;
        }
        try {
          return await asWriter(threadDir, () => runOwned(threadDir, options), seq);
        } catch (error) {
          if (!(error instanceof StaleObservation)) throw error;
        }
      }
    },
    new Set(options.secret_names),
  );
const runOwned = async (threadDir: string, options: RunnerOptions): Promise<void> => {
  const held = await seat(threadDir, options);
  if (held === undefined) return;
  await workSeat(threadDir, options, held);
};
const workSeat = async (threadDir: string, options: RunnerOptions, held: Seat): Promise<void> => {
  const writer = lockWriter({ threadDir, ...held });
  const handed = options.handed ?? {};
  const secretNames = new Set(options.secret_names);
  const values = hiddenValues(handed, secretNames);
  // A runner that cannot work the thread answers everything published to it, with an error that
  // never holds a handed value, and lets go.
  const cannotWork = async (error: string): Promise<void> => {
    const reason = maskText(values, error);
    const log = openEventLog(threadDir, values);
    await finishCanceled(threadDir);
    await loseClaimed(threadDir, log);
    await failSteers(threadDir, reason);
    await failQueued(threadDir, reason);
    await announceEnded(threadDir, log);
  };
  let active: Lifetime | undefined;
  // Set when a turn was left to a waiting runner that has the values this one lacks.
  let yielded = false;
  let waiting = false;
  try {
    await writer.setLock({});
    const first = await readRecord(threadDir);
    const loaded =
      first === undefined
        ? { error: "the thread record is missing" }
        : await loadDriver(first, options);
    if (first === undefined || "error" in loaded) {
      await endOrphan(threadDir, held.generation);
      throw new Error("error" in loaded ? loaded.error : "the thread record is missing");
    }
    const orphan_alive = await endOrphan(threadDir, held.generation);
    const lifetime: Lifetime = {
      env: options.env ?? process.env,
      handed,
      secretNames,
      threadDir,
      driver: loaded.driver,
      log: openEventLog(threadDir, values),
      killAfterMs: options.kill_after_ms ?? KILL_AFTER_MS,
      checks: options.checks ?? systemChecks,
      children: new Set(),
      turn: undefined,
      setLock: (patch) => {
        void writer.setLock(patch);
      },
      release: writer.release,
    };
    active = lifetime;
    const context = await threadContext(threadDir, first, {
      binary: loaded.binary,
      env: lifetime.env,
      hide: values,
      handed: lifetime.handed,
    });
    const { json_schema } = context;
    let conversation = lifetime.driver.open(context);
    await finishCanceled(threadDir);
    await recoverClaimed({
      lifetime,
      conversation,
      record: first,
      json_schema,
      orphan_alive,
      shared_server: loaded.surface.shared_server === true,
    });
    await announceEnded(threadDir, lifetime.log);
    for (;;) {
      const record = (await readRecord(threadDir)) ?? first;
      const request = await nextQueued(threadDir, record.model);
      if (request === undefined) break;
      if (record.closed_at !== undefined || record.closing_at !== undefined) {
        await cancelTurn(threadDir, request.turn_id);
        continue;
      }
      if (
        lacking(request.env, runnerHolds(lifetime)).length > 0 &&
        (await someoneWaits(threadDir, held.generation))
      ) {
        yielded = true;
        break;
      }
      if (!(await claimTurn(threadDir, request.turn_id, "run", values.some(Boolean)))) continue;
      // A turn whose sender handed values this runner's children would not get never runs with
      // others: it raced a runner started with other values past the send's own check, or the
      // conversation child it would run in was started without them.
      const child = lifetime.conversationEnv ?? lifetime.env;
      const refused =
        (await ceilingRefusal(record, request)) ??
        turnRefusal(request.env, runnerHolds(lifetime), child);
      if (refused !== undefined) {
        await finishTurn(threadDir, {
          turn_id: request.turn_id,
          status: "error",
          response: "",
          ended_at: now(),
          error: refused,
        });
        await announceEnded(threadDir, lifetime.log);
        continue;
      }
      if (lifetime.sessionUnsafe === true) {
        // The conversation keeps the session ref it would resume with; one that held a handed value
        // goes with it, and the next turn resumes what was last stored, if anything.
        await conversation.close();
        await killChildren(lifetime);
        lifetime.sessionUnsafe = false;
        const again = await threadContext(threadDir, record, {
          binary: loaded.binary,
          env: lifetime.env,
          hide: values,
          handed: lifetime.handed,
        });
        conversation = lifetime.driver.open(again);
      }
      lifetime.setLock({ turn_id: request.turn_id });
      await runTurn({ lifetime, conversation, record, request, json_schema }, conversation.run);
    }
    await conversation.close();
    await killChildren(lifetime);
  } catch (error) {
    if (active !== undefined) await killChildren(active);
    await cannotWork(error instanceof Error ? error.message : String(error));
  } finally {
    // Marked before the release, so a runner that takes the thread next already sees it.
    waiting = !yielded && Object.keys(handed).length > 0;
    if (waiting) await markWaiting(threadDir, held.generation, held.lock);
    await writer.release();
  }
  if (!yielded) await handOff(threadDir, held, options, waiting);
};

if (import.meta.main) {
  const args = process.argv.slice(2);
  // The handed env is read first: a launcher records the spawn only once it has handed it over.
  const { threadDir, options } = await runnerInput(args);
  // Every runner a launcher starts waits for that launcher's spawn record (launch.ts).
  if (options.generation !== undefined && args.includes(AWAIT_SPAWN))
    await spawnRecorded(threadDir, options.generation);
  await runThread(threadDir, options);
}
