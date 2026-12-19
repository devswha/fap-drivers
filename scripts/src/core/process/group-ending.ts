import { hasCode } from "../disk/files.ts";
import { freshReading, isAlive, isListed, processStart, ZOMBIE } from "./process-identity.ts";

export type Signal = "SIGINT" | "SIGTERM" | "SIGKILL";

/** Sends a signal as process.kill does: to a pid, or to a process group when `target` is negative. */
export type Kill = (target: number, signal: Signal) => void;

export const systemKill: Kill = (target, signal) => {
  process.kill(target, signal);
};

// A target that is already gone is not an error.
export const send = (kill: Kill, target: number, signal: Signal): void => {
  try {
    kill(target, signal);
  } catch (error) {
    if (hasCode(error, "ESRCH")) return;
    throw error;
  }
};

// The one rule for a group whose leader has exited: until the leader is reaped the group holds
// only exiting processes, and macOS refuses to signal such a group (EPERM) where Linux takes it.
// The group is ending, which is what the signal asked for. While the leader runs, EPERM is a real
// refusal.
export const endingRefusal = (error: unknown, leaderExited: boolean): boolean =>
  leaderExited && hasCode(error, "EPERM");

/** What the system answers about the processes this one started: signals, and whether a leader exited. */
export type Processes = {
  readonly kill: Kill;
  /** True once the process has exited, reaped or not: gone from the table, or only a zombie in it. */
  readonly leaderExited: (pid: number) => Promise<boolean>;
};

// Check isAlive again after processStart: a zombie seen alive before ps/stat may be reaped
// concurrently before ps runs, making processStart answer undefined instead of ZOMBIE.
// macOS answers `kill(pid, 0)` for a leader that is exiting before it lists it as a zombie, so
// a leader the process table no longer lists has exited too (code-yeongyu/fap-drivers#3).
export const isLeaderExited = async (
  pid: number,
  alive: (pid: number) => boolean = isAlive,
  startedAt: (pid: number) => Promise<string | undefined> = (p) =>
    freshReading(() => processStart(p)),
  listed: (pid: number) => Promise<boolean | undefined> = isListed,
): Promise<boolean> => {
  if (!alive(pid)) return true;
  const start = await startedAt(pid);
  if (start === ZOMBIE || !alive(pid)) return true;
  return start === undefined && (await listed(pid)) === false;
};

export const systemProcesses: Processes = {
  kill: systemKill,
  leaderExited: (pid) => isLeaderExited(pid),
};

/**
 * Signals the group `pid` leads, which this process started without spawnChild. A group that is
 * already gone is not an error, nor is one that refuses the signal once its leader has exited.
 */
export const endGroup = async (
  pid: number,
  signal: Signal,
  processes: Processes = systemProcesses,
): Promise<void> => {
  try {
    send(processes.kill, -pid, signal);
  } catch (error) {
    if (!hasCode(error, "EPERM")) throw error;
    if (!endingRefusal(error, await processes.leaderExited(pid))) throw error;
  }
};

export type Group = { readonly signal: (signal: Signal) => void };

export const ENDED: Group = { signal: () => undefined };

// Every group this process started, by its id. An ended one stays listed: a caller that still
// holds the pid must not reach whoever was given that id since.
export const groups = new Map<number, Group>();

/**
 * Signals a process group; one that is already gone is not an error. A group this process
 * started is signalled only while it is provably still that group, and never again once its
 * harness has exited. Any other id is the caller's to have identified.
 */
export const signalGroup = (pid: number, signal: Signal): void => {
  const own = groups.get(pid);
  if (own === undefined) send(systemKill, -pid, signal);
  else own.signal(signal);
};

/**
 * Ends a process group started by spawnChild (or an external group), forgiving EPERM once the
 * group's leader has exited while still throwing on a running leader's EPERM.
 */
export const endChildGroup = async (
  pid: number,
  signal: Signal,
  processes: Processes = systemProcesses,
): Promise<void> => {
  const own = groups.get(pid);
  if (own === ENDED) return;
  if (own === undefined) {
    await endGroup(pid, signal, processes);
    return;
  }
  try {
    own.signal(signal);
  } catch (error) {
    if (!hasCode(error, "EPERM")) throw error;
    if (!endingRefusal(error, await processes.leaderExited(pid))) throw error;
  }
};

/** A child spawned `detached` with Bun.spawn, which leads its own process group. */
export type GroupLeader = {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly signalCode: unknown;
  readonly exited: Promise<unknown>;
};

/**
 * Ends the group `child` leads and waits for its exit. A leader that has already exited, reaped or
 * not, is only waited for: no signal is sent in the window between its exit and its reaping, where
 * macOS refuses one (code-yeongyu/fap-drivers#17). A leader that exits between the look and the signal is still forgiven
 * by endGroup.
 */
export const stopGroup = async (
  child: GroupLeader,
  signal: Signal,
  processes: Processes = systemProcesses,
): Promise<void> => {
  const ended = child.exitCode !== null || child.signalCode !== null;
  if (!ended && !(await processes.leaderExited(child.pid)))
    await endGroup(child.pid, signal, processes);
  await child.exited;
};

/** Signals one process; one that is already gone is not an error. */
export const signalProcess = (pid: number, signal: Signal): void => {
  send(systemKill, pid, signal);
};
