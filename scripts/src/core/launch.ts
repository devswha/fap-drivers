import { constants, existsSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { capture } from "../device/reach.ts";
import { deliveryUnknown } from "../device/omo-outcome.ts";
import {
  bunBinary,
  childEnv,
  handedEnv,
  handedSecretNames,
  refuseEnv,
  type Settings,
} from "./env.ts";
import { handedPayload } from "./secret-parts.ts";
import { checkOf } from "./env-check.ts";
import { asNumber, now, readJson } from "./files.ts";
import type { TurnId } from "./ids.ts";
import {
  claimLock,
  identify,
  isLive,
  lockPath,
  readLock,
  recordSpawn,
  releaseLock,
  spawnPath,
  type RunnerLock,
} from "./lock.ts";
import { watchPaths, type Watching } from "./tail.ts";
import { Refusal } from "./result.ts";
import { oneReading } from "./process-identity.ts";
import { readTurns, type Turns } from "./turns.ts";
import { asWriter, otherWriters, selectionDir, workSequence, writersDir } from "./writers.ts";
import { withdrawSlot } from "./slots.ts";
import { HANDOVER_MS, handedOver, heldOver } from "./handover.ts";

import { ledgerPath, sequence, StaleObservation } from "./writer-ledger.ts";
import { claimSeat } from "./seat.ts";

const RUNNER = join(import.meta.dir, "runner.ts");

const releaseFailure = async (
  threadDir: string,
  generation: number,
  lock: RunnerLock,
): Promise<string | undefined> => {
  try {
    await releaseLock(threadDir, generation, lock);
    return undefined;
  } catch (error) {
    return String(error);
  }
};

// A start that failed after the call stored its turn leaves that turn for a later start: the
// call's delivery is unknown, never refused.
const failedStart = (error: unknown, release?: string): Refusal => {
  const failed = error instanceof Refusal ? error.body : undefined;
  return deliveryUnknown(
    new Refusal("device_unavailable", failed?.message ?? String(error), {
      details: { ...failed?.details, ...(release === undefined ? {} : { release }) },
    }),
  );
};

// herdr-core ends everything a remote command started when the command returns, a detached
// child included. A call that arrived that way therefore starts the runner as a terminal of its
// own, which herdr-core keeps until the runner exits. The runner is started only once the call
// stored its turn, which a later start runs, so a start that failed leaves the call's delivery
// unknown, never refused.
const startInTerminal = async (
  settings: Settings,
  argv: readonly string[],
  discardStderr = false,
): Promise<void> => {
  const name = `harness-${basename(argv[2] ?? "").slice(-12)}`;
  const flags = ["--bg", "--rm", "--no-notify", "--no-parent", "--name", name];
  const command = discardStderr ? ["sh", "-c", 'exec "$@" 2>/dev/null', "sh", ...argv] : argv;
  const started = await capture(settings, ["hc", "run", ...flags, "--", ...command]);
  if (started.exit_code === 0) return;
  throw new Refusal("device_unavailable", "herdr-core did not start the runner.", {
    details: { output: `${started.stdout}${started.stderr}`.trim().slice(-300) },
  });
};

// The writer's open waits for the runner to open the other end. A runner that never does is
// given up on: opening the reading end here lets the waiting open return, and nothing was sent.
const writeFifo = async (fifo: string, text: string): Promise<void> => {
  const writing = (async () => {
    const handle = await open(fifo, "w");
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), HANDOVER_MS);
  });
  const first = await Promise.race([writing.then(() => "sent" as const), late]);
  clearTimeout(timer);
  if (first === "sent") return;
  const reader = await open(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
  await reader.close();
  await writing.catch(() => undefined);
  throw new Error("The runner did not open its environment pipe.");
};

// herdr-core starts a terminal with its own environment, not this process's, so what the caller
// handed over (handedEnv) goes to the runner through a pipe in a private folder, which the runner
// reads once at start. It is never on a command line, in a file, in a log or in a helper's
// environment. A runner that never took it runs nothing, so what it was started for is withdrawn.
const startHanded = async (
  settings: Settings,
  argv: readonly string[],
  handed: Readonly<Record<string, string>>,
): Promise<void> => {
  const dir = await mkdtemp(join(settings.env["TMPDIR"] ?? tmpdir(), "omo-harness-env-"));
  const fifo = join(dir, "env");
  try {
    const made = await capture(settings, ["mkfifo", "-m", "600", fifo]);
    if (made.exit_code !== 0) throw new Error("Could not create the environment pipe.");
    await startInTerminal(settings, [...argv, "--env-fifo", fifo], true);
    await writeFifo(fifo, handedPayload(handed, handedSecretNames(settings)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const claimLaunch = async (threadDir: string, check: RunnerLock["env"]) => {
  const changes = watchPaths([threadDir]);
  try {
    for (;;) {
      const lock: RunnerLock = { at: now(), launcher: process.pid, ...(check && { env: check }) };
      const claim = await claimLock(threadDir, lock);
      if (claim.kind === "won") return { generation: claim.generation, lock };
      const current = await readLock(threadDir);
      if (!(await isLive(current))) continue;
      if (current?.pid !== undefined) return undefined;
      await changes.next();
    }
  } finally {
    changes.close();
  }
};

const refusedEnv = (handed: Readonly<Record<string, string>>) =>
  refuseEnv(
    "env_not_applied",
    Object.keys(handed).sort(),
    "The runner could not take the handed environment",
    "Retry after checking the runner and its temporary folder.",
  );

// Detached and unreferenced: the runner leads its own session, so it outlives the eval cell, the
// call and the agent session that started it. The launcher claims the next lock generation and
// hands it over, so exactly one runner is started however many senders race.
// `published` is the slot this call itself just published: one no runner could be started for is
// withdrawn. A runner restarted for a slot an earlier call was answered for never removes it; the
// next retry starts one again. Any other failure leaves the stored turn for a later start: the
// call's delivery is unknown (failedStart), and a lock that cannot be released is said.
export const ensureRunner = async (
  settings: Settings,
  threadDir: string,
  published?: TurnId,
  accepted = false,
): Promise<void> => {
  const handed = handedEnv(settings);
  // The lock holds salted hashes of the handed values (never the values), which the runner keeps.
  const check = checkOf(handed);
  const claim = await claimLaunch(threadDir, check).catch((error: unknown) => {
    throw failedStart(error);
  });
  if (claim === undefined) {
    // A runner holds the thread. It looks at the queue again after its release, so a caller that
    // hands nothing is served by it; one that hands values waits to see them taken, and starts
    // one itself once the thread is let go (a call of its own, which answers for itself).
    if (check === undefined) return;
    const held = await heldOver(threadDir, handed, published).catch(async () => {
      if (published !== undefined && !accepted) await withdrawSlot(threadDir, published);
      throw refusedEnv(handed);
    });
    if (held === "taken") return;
    return ensureRunner(settings, threadDir, published, accepted);
  }
  // Values that were handed and never taken: this call's own slot goes, and it is refused by
  // name. Without values the stored turn stays for a later start.
  const failed = async (error: unknown): Promise<Refusal> => {
    let release: string | undefined;
    try {
      if (check !== undefined && published !== undefined && !accepted)
        await withdrawSlot(threadDir, published);
    } finally {
      if ((await readLock(threadDir))?.pid === undefined)
        release = await releaseFailure(threadDir, claim.generation, claim.lock);
    }
    return check !== undefined && error instanceof Error
      ? refusedEnv(handed)
      : failedStart(error, release);
  };
  let pid: number | undefined;
  let ended: Promise<unknown> = new Promise(() => undefined);
  try {
    // Every runner a launcher starts waits for that launcher's spawn record (spawnRecorded), after
    // it has read what was handed to it.
    const argv = [bunBinary(), RUNNER, threadDir, String(claim.generation), AWAIT_SPAWN];
    if (settings.env["OMO_HARNESS_VIA"] === "hc") {
      if (check === undefined) {
        await startInTerminal(settings, argv);
      } else {
        await startHanded(settings, argv, handed);
      }
    } else {
      const runner = Bun.spawn(check === undefined ? argv : [...argv, "--env-stdin"], {
        env: childEnv(settings.env),
        stdin: check === undefined ? "ignore" : "pipe",
        stdout: "ignore",
        stderr: check === undefined ? Bun.file(join(threadDir, "runner.log")) : "ignore",
        detached: true,
      });
      runner.unref();
      pid = runner.pid;
      ended = runner.exited;
      // Written and flushed into the pipe before this call returns: a launcher that exits right
      // after (a device's one-shot call) would otherwise take an unwritten handover with it, as a
      // Blob stdin does where the parent writes it from its own loop (macOS). Never on disk.
      if (check !== undefined && typeof runner.stdin === "object") {
        await runner.stdin.write(handedPayload(handed, handedSecretNames(settings)));
        await runner.stdin.end();
      }
    }
  } catch (error) {
    throw await failed(error);
  }
  // A terminal's runner pid is not known here: recorded without one, so the grace decides.
  await recordSpawn(threadDir, claim.generation, pid);
  // Its seat is what says the runner took the env; it is written only after the record above. A
  // terminal's runner is not this process's child, so only its seat can say so.
  if (check !== undefined)
    await handedOver(threadDir, { generation: claim.generation, published }, handed, ended).catch(
      async (error: unknown) => {
        throw await failed(error);
      },
    );
};

/** Told to a runner whose launcher records its pid after the spawn (see spawnRecorded). */
export const AWAIT_SPAWN = "--await-spawn";

/**
 * Resolves once the launcher of `generation` has recorded the spawn, or is gone and never will.
 * A runner waits for it before any work, so that record never lands after the thread was seen
 * idle: once a runner's work can be observed, its launcher has nothing left to write.
 */
/** What a waiting runner watches for its spawn record: its thread folder. */
export const spawnWatch = (threadDir: string, rescan_ms?: number, watching?: Watching) =>
  watchPaths([threadDir], rescan_ms, watching);

export const spawnRecorded = async (
  threadDir: string,
  generation: number,
  changes = spawnWatch(threadDir),
): Promise<void> => {
  try {
    for (;;) {
      if (existsSync(spawnPath(threadDir, generation))) return;
      const claimed = await readJson(lockPath(threadDir, generation));
      const launcher = asNumber(claimed?.["launcher"]);
      // A dead or unreaped launcher never records the spawn.
      if (launcher === undefined || (await identify(launcher, undefined)) === "gone") return;
      await changes.next();
    }
  } finally {
    changes.close();
  }
};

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
