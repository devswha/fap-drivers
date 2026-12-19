import { mkdirSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import type { CheckBoundary } from "../checks/check-exec.ts";
import { hasCode } from "../disk/files.ts";
import type { Driver, Env, SpawnCommand } from "../../driver-kit/contract.ts";
import { spawnChild, type Spawned } from "../process/child.ts";
import { endChildGroup } from "../process/group-ending.ts";
import { childEnv } from "../env-secrets/env.ts";
import { turnRefusal, type EnvCheck } from "../env-secrets/env-check.ts";
import type { EventLog } from "../events/events.ts";
import type { TurnId } from "../primitives/ids.ts";
import { handedBoth } from "../primitives/host-names.ts";
import { appendTextSync } from "../redaction/publication.ts";
import {
  isAlive,
  readProcessStart,
  releaseLock,
  updateLock,
  ZOMBIE,
  type RunnerLock,
} from "../process/lock.ts";
import { turnFiles } from "../thread-store/slots.ts";
import type { Subagents } from "../subagents/subagents.ts";

export const KILL_AFTER_MS = 10_000;

export type RunnerOptions = {
  readonly env?: Env;
  /** What a launcher handed this runner over its pipe, already part of `env`. */
  readonly handed?: Readonly<Record<string, string>>;
  readonly secret_names?: readonly string[];
  /** How long an interrupted turn may take to end before its process group is killed. */
  readonly kill_after_ms?: number;
  /** The lock generation a launcher claimed for this runner. */
  readonly generation?: number;
  /** Where built-in drivers live; tests point it elsewhere. */
  readonly builtin_dir?: string;
  /**
   * Runs between the lock's release and the last look at the queue. Only a runner a test starts
   * itself passes one (tests/support/gated-runner.ts); the shipped entry point never does.
   */
  readonly after_release?: () => Promise<void>;
  /** What the thread's checks run in and are timed by; tests hand a fake executor and clock. */
  readonly checks?: CheckBoundary;
};

// Everything one runner process holds for its thread: the lock it owns, the event log, the
// children it started and the turn whose raw file an rpc child's lines are copied into.
export type Lifetime = {
  readonly env: Env;
  /** This machine's id, taken once at the runner's start. */
  readonly machine: string;
  /** What this runner was handed, by name: every child inherits it, so no log of any keeps it. */
  readonly handed: Readonly<Record<string, string>>;
  readonly secretNames?: ReadonlySet<string>;
  readonly threadDir: string;
  readonly driver: Driver;
  readonly log: EventLog;
  readonly killAfterMs: number;
  readonly checks: CheckBoundary;
  readonly children: Set<Spawned>;
  /** The open turn, or undefined between turns. */
  turn: TurnId | undefined;
  /** What the live conversation child was started with, which every later turn runs in. */
  conversationEnv?: Readonly<Record<string, string>> | undefined;
  /**
   * Set when a turn's session ref held a handed value: the conversation, which keeps that ref to
   * resume with, is closed and opened again before the next turn.
   */
  sessionUnsafe?: boolean;
  /** The subagents the harness started, kept across turns: a child outlives the turn that made it. */
  subagents?: Subagents;
  readonly setLock: (patch: Partial<RunnerLock>) => void;
  readonly release: () => Promise<void>;
};

export type LockSeat = {
  readonly threadDir: string;
  readonly generation: number;
  readonly lock: RunnerLock;
};

// Lock writes are queued, so a child pid recorded from a synchronous spawn can never be
// overwritten by an older write landing late. A patch that arrives after the release (a child's
// start time read slowly) is dropped: written, it would bring the released lock back to life.
export const lockWriter = (seat: LockSeat) => {
  let lock = seat.lock;
  let writes: Promise<void> = Promise.resolve();
  let released = false;
  return {
    setLock: (patch: Partial<RunnerLock>): Promise<void> => {
      if (released) return writes;
      lock = { ...lock, ...patch };
      const snapshot = lock;
      writes = writes.then(() => updateLock(seat.threadDir, seat.generation, snapshot));
      return writes;
    },
    release: async (): Promise<void> => {
      released = true;
      await writes;
      await releaseLock(seat.threadDir, seat.generation, lock);
    },
  };
};

// One counter for this runner's whole lifetime, so two conversation children that start in the
// same millisecond (a relay turn starts one short child per step) still get their own logs.
let spawnSeq = 0;

const outputOf = (lifetime: Lifetime, command: SpawnCommand, turn: TurnId) => {
  if (command.scope === "turn") {
    const files = turnFiles(lifetime.threadDir, turn);
    return { stdout: files.raw, stderr: files.stderr, onLine: () => undefined };
  }
  const dir = join(lifetime.threadDir, "rpc");
  // Made inside the thread's own folder, never with it: a removed thread is not made again.
  try {
    mkdirSync(dir);
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  spawnSeq += 1;
  const stamp = `${spawnSeq}-${Date.now()}`;
  return {
    stdout: join(dir, `${stamp}.ndjson`),
    stderr: join(dir, `${stamp}.stderr.log`),
    onLine: (line: string) => {
      const open = lifetime.turn;
      if (open !== undefined) appendTextSync(turnFiles(lifetime.threadDir, open).raw, `${line}\n`);
    },
  };
};

// Every child is told which thread it is and on which machine, after the driver's scrub, so a
// thread it creates records this one as its parent whatever the harness hides from it.
// A skill one release older reads the names it had then, so both are handed (host-names.ts).
const identityEnv = (threadDir: string, machine: string) =>
  handedBoth({
    FAP_DRIVERS_THREAD: basename(threadDir),
    FAP_DRIVERS_MACHINE: machine,
  });

/**
 * What the runner holds: its environment and what it was handed. An MCP server's secret is in
 * the second only (runner-input.ts), and a turn sent with one is the runner's to serve all the same.
 */
export const runnerHolds = (lifetime: Pick<Lifetime, "env" | "handed">): Env => ({
  ...lifetime.env,
  ...lifetime.handed,
});

// A turn's child is started with what its sender handed over, as the child gets it, or not at all.
export const spawnFor = (
  lifetime: Lifetime,
  command: SpawnCommand,
  turn: TurnId,
  check?: EnvCheck,
): Spawned => {
  const env: Record<string, string> = {
    ...childEnv(command.env, { scrub: lifetime.driver.scrub_env ?? [] }),
    ...identityEnv(lifetime.threadDir, lifetime.machine),
  };
  const refused = turnRefusal(check, runnerHolds(lifetime), env);
  if (refused !== undefined) throw new Error(refused);
  // Neither what this turn's sender handed over nor what the runner was handed (which a later
  // turn's child inherits, whoever sent it) reaches the child's logs as it is, nor its argv.
  const named = Object.fromEntries(
    Object.keys(check?.hashes ?? {}).flatMap((name) => {
      const value = env[name];
      return value === undefined ? [] : [[name, value]];
    }),
  );
  const handed = { ...named, ...lifetime.handed };
  const output = outputOf(lifetime, command, turn);
  const stderr_hide = Object.values(lifetime.driver.hidden_env ?? {});
  const spawned = spawnChild(
    { ...command, env },
    {
      ...output,
      handed,
      stderr_hide,
      ...(lifetime.secretNames === undefined ? {} : { secretNames: lifetime.secretNames }),
    },
  );
  if (command.scope === "conversation") {
    lifetime.conversationEnv = env;
    void spawned.exited.then(
      () => {
        if (lifetime.conversationEnv === env) lifetime.conversationEnv = undefined;
      },
      () => undefined,
    );
  }
  // Once the tail has handed a conversation child's every line to the open turn's raw record,
  // its own log is spent: a relay turn would otherwise leave one file per poll behind it. The
  // removal is best effort on purpose; after the child is gone a leftover costs disk, while a
  // thrown cleanup in a healthy runner costs the turn after it.
  const spend = (): void => {
    if (command.scope !== "conversation") return;
    try {
      rmSync(output.stdout, { force: true });
      // Its stderr log goes too unless the child wrote something there worth keeping.
      if ((statSync(output.stderr, { throwIfNoEntry: false })?.size ?? 0) === 0) {
        rmSync(output.stderr, { force: true });
      }
    } catch {
      // nothing more this runner can do for a log it can no longer remove
    }
  };
  // A child stays this runner's until it has exited and its output is copied and spent, so
  // killChildren ends it and waits for that, and nothing of the runner touches the thread's
  // folder after the runner lets go of the lock (a remove racing a reader's removal of the whole
  // folder stops that removal partway, sisyphuslabs/omo-harness-skill#16). A copy that failed leaves its log, and the child
  // stays owned until it exits; the failure is what `drained` rejects with.
  const drained = Promise.allSettled([spawned.exited, spawned.drained])
    .then(() => Promise.all([spawned.exited, spawned.drained]))
    .then(spend);
  const child: Spawned = { ...spawned, drained };
  lifetime.children.add(child);
  const disown = (): void => {
    lifetime.children.delete(child);
  };
  void drained.then(disown, disown);
  void readProcessStart(child.pid).then((started) => {
    if (started === ZOMBIE || (started === undefined && !isAlive(child.pid))) return;
    lifetime.setLock({
      child_pid: child.pid,
      ...(started === undefined ? {} : { child_started_at: started }),
    });
  });
  return child;
};

/**
 * Kills every child group this runner still owns, then waits for each to exit and for every
 * copy of its output to settle; rejects with the first copy that failed.
 */
export const killChildren = async (lifetime: Lifetime): Promise<void> => {
  const owned = [...lifetime.children];
  await Promise.all(owned.map((child) => endChildGroup(child.pid, "SIGKILL")));
  const settled = await Promise.allSettled(owned.flatMap((child) => [child.exited, child.drained]));
  for (const result of settled) if (result.status === "rejected") throw result.reason;
};
