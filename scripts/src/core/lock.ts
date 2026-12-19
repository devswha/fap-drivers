import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { storedCheck, type EnvCheck } from "./env-check.ts";
import {
  asNumber,
  asText,
  createExclusive,
  hasCode,
  isRecord,
  now,
  readJson,
  writeJson,
} from "./files.ts";
import { TurnId } from "./ids.ts";

// One runner works a thread's turns in order. The lock is the file runner.<n>.json with the
// highest n. Only its owner writes it, and it is released by writing `released_at`, never by
// deleting it, so a taker only ever creates the next generation and cannot clobber a live lock.
// A launcher claims a generation and starts the runner, which then writes its own pid and start
// time into that generation. The launcher may exit at once (a one-shot CLI call does), so until
// the runner has written its pid the lock counts as live for a short grace period.
// A launcher's generation past that grace is arbitrated by its seat file, created exclusively:
// the runner creating it is admitted, a taker creating it has superseded the generation, and
// neither can then take the other's place.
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

export type HeldLock = RunnerLock & { readonly generation: number };

export type Claim =
  | { readonly kind: "won"; readonly generation: number }
  | { readonly kind: "lost" };

// The process table, the clock and the folder listing, injectable so liveness and the listing
// race are tested without real processes, real waiting or real timing luck.
export type Liveness = {
  readonly alive: (pid: number) => boolean;
  readonly startedAt: (pid: number) => Promise<string | undefined>;
  readonly now: () => number;
  /** The generation numbers in the thread folder, ascending. */
  readonly generations?: (threadDir: string) => Promise<number[]>;
};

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

export const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (hasCode(error, "ESRCH")) return false;
    if (hasCode(error, "EPERM")) return true;
    throw error;
  }
};

/** What processStart answers for a process that has exited and waits only to be reaped. */
export const ZOMBIE = "zombie";

// A killed process stays in the table, signalable and with its start time, until its parent
// reaps it. It runs nothing and holds nothing, so it reads as an exited one.
const askPs = async (pid: number): Promise<string | undefined> => {
  const child = Bun.spawn(["ps", "-o", "stat=,lstart=", "-p", String(pid)], {
    env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin", LC_ALL: "C" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  const [stat = "", ...start] = text.trim().split(/\s+/);
  if (code !== 0 || stat === "") return undefined;
  if (stat.startsWith("Z")) return ZOMBIE;
  return start.length === 0 ? undefined : start.join(" ");
};

// The start time `ps` prints for a pid, or undefined when it cannot be read. A `ps` that cannot
// be started (none on PATH, not executable, no process or descriptor to spare: every failure of
// the system call, which is what carries a code) is the same answer as one that exits nonzero.
// Neither says the process is gone, so the lookup never throws and its caller decides.
export const processStart = async (pid: number): Promise<string | undefined> => {
  try {
    return await askPs(pid);
  } catch (error) {
    if (isRecord(error) && typeof error["code"] === "string") return undefined;
    throw error;
  }
};

/** Whether `pid` still is the process that started at `started_at`. */
export type Identity = "same" | "gone" | "unknown";

// A start time that cannot be read, or was never recorded, says nothing about a pid that lives:
// the process is `gone` only when the pid is dead or provably started at another time. A lookup
// that fails because the process ended under it is told apart by asking again whether it lives.
// The rule for a pid that lives and cannot be identified is to fail closed: it keeps what its
// record says it holds. A contender loses its claim to that lock, a close answers `turn_running`
// for a turn it has open, and its harness is left alone, all without an error.
export const identify = async (
  pid: number,
  started_at: string | undefined,
  liveness: Liveness = systemLiveness,
): Promise<Identity> => {
  if (!liveness.alive(pid)) return "gone";
  const started = await liveness.startedAt(pid);
  if (started === ZOMBIE) return "gone";
  if (started === undefined) return liveness.alive(pid) ? "unknown" : "gone";
  if (started_at === undefined) return "unknown";
  return started === started_at ? "same" : "gone";
};

/** True only on positive evidence: the pid lives and started when the record says it did. */
export const isSameProcess = async (
  pid: number,
  started_at: string | undefined,
  liveness: Liveness = systemLiveness,
): Promise<boolean> => (await identify(pid, started_at, liveness)) === "same";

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
  alive: isAlive,
  startedAt: processStart,
  now: Date.now,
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
    if (held !== undefined) return held;
  }
};

// A lock is taken over only from a holder that is provably gone. One whose identity cannot be
// told may be working a turn, so it keeps the lock; a holder that never wrote its pid keeps it
// for the launch grace.
export const isLive = async (
  lock: RunnerLock | undefined,
  liveness: Liveness = systemLiveness,
): Promise<boolean> => {
  if (lock === undefined || lock.released_at !== undefined) return false;
  if (lock.pid === undefined) return liveness.now() - Date.parse(lock.at) < LAUNCH_GRACE_MS;
  return (await identify(lock.pid, lock.started_at, liveness)) !== "gone";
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
  if (await createExclusive(seatPath(threadDir, held.generation), { at: now() })) return true;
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
  if (!(await createExclusive(seatPath(threadDir, generation), lock))) return false;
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
