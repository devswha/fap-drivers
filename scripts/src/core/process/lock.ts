import { claimSeat } from "./seat.ts";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { storedCheck, type EnvCheck } from "../env-secrets/env-check.ts";
import {
  asNumber,
  asText,
  createExclusive,
  hasCode,
  now,
  readJson,
  writeJson,
} from "../disk/files.ts";
import { identify, processLiveness, type Liveness } from "./process-identity.ts";
export {
  identify,
  isAlive,
  isSameProcess,
  processStart,
  readProcessStart,
  requireOwnStart,
  ZOMBIE,
  type Identity,
  type Liveness,
} from "./process-identity.ts";
import { TurnId } from "../primitives/ids.ts";

// Only the newest generation can run. Owners release rather than unlink their lock;
// a delayed terminal and a taker arbitrate an unclaimed generation through its seat.
export type RunnerLock = {
  readonly at: string;
  readonly pid?: number;
  /** The process start time of `pid`, so a reused pid is not taken for a live runner. */
  readonly started_at?: string;
  readonly launcher?: number;
  readonly turn_id?: TurnId;
  readonly child_pid?: number;
  /** The process start time of `child_pid`, so a new runner never signals a reused pid. */
  readonly child_started_at?: string;
  readonly released_at?: string;
  /** What its launcher handed over in connect({ env }), as salted hashes; never the values. */
  readonly env?: EnvCheck;
};

type Seated = {
  readonly seat?: RunnerLock;
  readonly spawned_pid?: number;
  /** The launcher has recorded its spawn, with the runner's pid when it had one. */
  readonly spawn_recorded?: true;
};
export type HeldLock = RunnerLock & Seated & { readonly generation: number };

export type Claim =
  | { readonly kind: "won"; readonly generation: number }
  | { readonly kind: "lost" };

// The process table, the clock and the folder listing, injectable so liveness and the listing
// race are tested without real processes, real waiting or real timing luck.

const LAUNCH_GRACE_MS = 30_000;
// A taker may have listed a generation just before the winner of the next one prunes it. Only
// generations this far below the newest are pruned, so a file a taker listed is still there
// when it reads it, unless eight more generations were taken in between.
const KEPT_GENERATIONS = 8;
const GENERATION = /^runner\.(\d+)\.json$/;

export const lockPath = (threadDir: string, generation: number): string =>
  join(threadDir, `runner.${generation}.json`);

const seatPath = (threadDir: string, generation: number): string =>
  join(threadDir, `runner.${generation}.seat.json`);

export const spawnPath = (threadDir: string, generation: number): string =>
  join(threadDir, `runner.${generation}.spawn.json`);

/** The launcher owns this file; writing the runner's lock after spawn could undo its release. */
export const recordSpawn = (threadDir: string, generation: number, pid?: number): Promise<void> =>
  writeJson(spawnPath(threadDir, generation), pid === undefined ? {} : { pid });

export const generationsIn = async (threadDir: string): Promise<number[]> => {
  let names: string[];
  try {
    names = await readdir(threadDir);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
  return names
    .map((name) => GENERATION.exec(name)?.[1])
    .filter((digits) => digits !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
};

export const systemLiveness: Liveness = {
  ...processLiveness,
  generations: generationsIn,
};

const readHeld = async (path: string, generation: number): Promise<HeldLock | undefined> => {
  const json = await readJson(path);
  if (json === undefined) return undefined;
  const pick = (key: string) => asNumber(json[key]);
  const pid = pick("pid");
  const launcher = pick("launcher");
  const child_pid = pick("child_pid");
  const started_at = asText(json["started_at"]);
  const child_started_at = asText(json["child_started_at"]);
  const turn = asText(json["turn_id"]);
  const released_at = asText(json["released_at"]);
  const env = storedCheck(json["env"]);
  return {
    generation,
    at: asText(json["at"]) ?? "",
    ...(pid === undefined ? {} : { pid }),
    ...(started_at === undefined ? {} : { started_at }),
    ...(launcher === undefined ? {} : { launcher }),
    ...(turn === undefined ? {} : { turn_id: TurnId(turn) }),
    ...(child_pid === undefined ? {} : { child_pid }),
    ...(child_started_at === undefined ? {} : { child_started_at }),
    ...(released_at === undefined ? {} : { released_at }),
    ...(env === undefined ? {} : { env }),
  };
};

/** The seat of `generation`: written by the runner it admitted, once that runner took its env. */
export const seatOf = (threadDir: string, generation: number): Promise<HeldLock | undefined> =>
  readHeld(seatPath(threadDir, generation), generation);

export const readGeneration = (
  threadDir: string,
  generation: number,
): Promise<HeldLock | undefined> => readHeld(lockPath(threadDir, generation), generation);

/** Every generation below `generation` whose file is still there, oldest first. */
export const earlierGenerations = async (
  threadDir: string,
  generation: number,
): Promise<HeldLock[]> => {
  const below = (await generationsIn(threadDir)).filter((number) => number < generation);
  const held = await Promise.all(below.map((number) => readGeneration(threadDir, number)));
  return held.filter((lock) => lock !== undefined);
};

// A highest listed generation with no file was pruned between the listing and the read, which
// only happens when newer generations exist, so the folder is listed again rather than read as
// "no lock" (which would let this caller take generation 1 beside a live lock).
export const readLock = async (
  threadDir: string,
  liveness: Liveness = systemLiveness,
): Promise<HeldLock | undefined> => {
  const list = liveness.generations ?? generationsIn;
  for (;;) {
    const generation = (await list(threadDir)).at(-1);
    if (generation === undefined) return undefined;
    const held = await readGeneration(threadDir, generation);
    if (held === undefined) continue;
    if (held.pid !== undefined || held.released_at !== undefined) return held;
    const seat = await readHeld(seatPath(threadDir, generation), generation);
    if (seat !== undefined) return { ...held, seat };
    const spawned = await readJson(spawnPath(threadDir, generation));
    if (spawned === undefined) return held;
    const spawned_pid = asNumber(spawned["pid"]);
    return { ...held, spawn_recorded: true, ...(spawned_pid === undefined ? {} : { spawned_pid }) };
  }
};

// A lock is taken over only from a holder that is provably gone. One whose identity cannot be
// told may be working a turn, so it keeps the lock; a holder that never wrote its pid keeps it
// for the launch grace.
export const isLive = async (
  lock: (RunnerLock & Seated) | undefined,
  liveness: Liveness = systemLiveness,
): Promise<boolean> => {
  if (lock === undefined || lock.released_at !== undefined) return false;
  if (lock.seat?.released_at !== undefined) return false;
  if (lock.pid !== undefined)
    return (await identify(lock.pid, lock.started_at, liveness)) !== "gone";
  if (lock.seat?.pid !== undefined)
    return (await identify(lock.seat.pid, lock.seat.started_at, liveness)) !== "gone";
  if (lock.spawned_pid !== undefined) {
    return (await identify(lock.spawned_pid, undefined, liveness)) !== "gone";
  }
  // A launcher that has not recorded its spawn may be between the spawn and the record: while it
  // lives no one takes its generation over, so the record never lands after another runner's end.
  if (lock.spawn_recorded !== true && lock.launcher !== undefined) {
    return (await identify(lock.launcher, undefined, liveness)) !== "gone";
  }
  return liveness.now() - Date.parse(lock.at) < LAUNCH_GRACE_MS;
};

// The exclusive create is the whole arbitration: two takers that read the same stale generation
// both try n + 1, and exactly one of them creates it.
export const takeGeneration = async (
  threadDir: string,
  generation: number,
  lock: RunnerLock,
): Promise<Claim> => {
  if (!(await createExclusive(lockPath(threadDir, generation), lock))) return { kind: "lost" };
  const older = (await generationsIn(threadDir)).filter(
    (number) => number < generation - KEPT_GENERATIONS,
  );
  const stale = older.flatMap((number) => [
    lockPath(threadDir, number),
    seatPath(threadDir, number),
    spawnPath(threadDir, number),
  ]);
  await Promise.all(stale.map((path) => rm(path, { force: true })));
  return { kind: "won", generation };
};

// Only a launcher's generation, which no runner has written its pid into yet, needs its seat
// won before it is superseded. A seat already taken counts while its holder lives: a runner
// admitted but not yet written into the lock, or another taker inside its grace.
const supersede = async (
  threadDir: string,
  held: HeldLock,
  liveness: Liveness,
): Promise<boolean> => {
  if (held.pid !== undefined || held.released_at !== undefined) return true;
  if (claimSeat(threadDir, held.generation, { at: now() })) return true;
  const seat = await readHeld(seatPath(threadDir, held.generation), held.generation);
  return !(await isLive(seat, liveness));
};

export const claimLock = async (
  threadDir: string,
  lock: RunnerLock,
  liveness: Liveness = systemLiveness,
): Promise<Claim> => {
  const current = await readLock(threadDir, liveness);
  if (await isLive(current, liveness)) return { kind: "lost" };
  if (current !== undefined && !(await supersede(threadDir, current, liveness))) {
    return { kind: "lost" };
  }
  return takeGeneration(threadDir, (current?.generation ?? 0) + 1, lock);
};

/**
 * A runner started for a reserved generation works only if it wins that generation's seat and
 * the generation is still the newest; otherwise it was superseded and must start nothing.
 */
export const admitRunner = async (
  threadDir: string,
  generation: number,
  lock: RunnerLock,
): Promise<boolean> => {
  // A runner started late for a generation already superseded touches nothing in the thread.
  if ((await generationsIn(threadDir)).at(-1) !== generation) return false;
  if (!claimSeat(threadDir, generation, lock)) return false;
  const current = await readLock(threadDir);
  return current?.generation === generation && current.released_at === undefined;
};

/** Owner only: rewrites the owner's own generation in place. */
export const updateLock = (
  threadDir: string,
  generation: number,
  lock: RunnerLock,
): Promise<void> => writeJson(lockPath(threadDir, generation), lock);

/** Owner only: marks the owner's generation released. */
export const releaseLock = (
  threadDir: string,
  generation: number,
  lock: RunnerLock,
): Promise<void> => updateLock(threadDir, generation, { ...lock, released_at: now() });
