import { Refusal } from "../primitives/result.ts";
import { machineEnv } from "../env-secrets/machine-env.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, readFileSync } from "node:fs";
import { systemClock, type Clock } from "../primitives/clock.ts";
import { hasCode, isRecord } from "../disk/files.ts";
import { hostSetting } from "../primitives/host-names.ts";
export type Liveness = {
  readonly alive: (pid: number) => boolean;
  /** A pid's start, read the way `recorded` (a start taken earlier, if any) was written. */
  readonly startedAt: (pid: number, recorded?: string) => Promise<string | undefined>;
  readonly now: () => number;
  /** The generation numbers in the thread folder, ascending. */
  readonly generations?: (threadDir: string) => Promise<number[]>;
};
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

// A start is compared with one read later, maybe by another process with another zone, so it
// never depends on local time. On Linux it is the kernel's: the boot's id and the start in clock
// ticks since that boot (/proc/<pid>/stat field 22). Elsewhere it is `ps`'s start time in UTC,
// in the C locale. A start recorded by an earlier version (`ps` in the reader's local time, no
// prefix) is still read that way, so a live writer recorded before an upgrade stays itself.
// Every recorded start is read again by the method that recorded it, and compared only with a
// start of its own form: a fallback is chosen only when a start is first recorded. A recorded
// kernel start that this reader cannot read (no process table here) leaves the pid unknown,
// never gone.
const BOOT = "boot:";
const UTC = "utc:";
type Method = "kernel" | "utc" | "local";
const methodOf = (recorded: string | undefined): Method =>
  recorded === undefined || recorded.startsWith(BOOT)
    ? "kernel"
    : recorded.startsWith(UTC)
      ? "utc"
      : "local";
// Where the kernel's process table is mounted. A folder without one (no `self/stat`) makes the
// lookup go through `ps`, as on a machine without procfs; tests that step `ps` name one.
const procRoot = (): string => hostSetting(machineEnv(), "FAP_DRIVERS_PROC") ?? "/proc";

// A killed process stays in the table, signalable and with its start time, until its parent
// reaps it. It runs nothing and holds nothing, so it reads as an exited one.
const readProc = (root: string, pid: number): string | undefined => {
  const stat = readFileSync(`${root}/${pid}/stat`, "utf8");
  // The command name (field 2) may hold spaces and parentheses; fields 3 on follow the last `)`.
  const [state = "", ...rest] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (state === "Z" || state === "X") return ZOMBIE;
  const ticks = rest[22 - 4];
  if (ticks === undefined) return undefined;
  const boot = readFileSync(`${root}/sys/kernel/random/boot_id`, "utf8").trim();
  return `${BOOT}${boot}:${ticks}`;
};

const askPs = async (pid: number, utc: boolean): Promise<string | undefined> => {
  const zone = utc ? { TZ: "UTC" } : {};
  const child = Bun.spawn(["ps", "-o", "stat=,lstart=", "-p", String(pid)], {
    env: { PATH: machineEnv()["PATH"] ?? "/bin:/usr/bin", LC_ALL: "C", ...zone },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  const [stat = "", ...start] = text.trim().split(/\s+/);
  if (code !== 0 || stat === "") return undefined;
  // On Darwin, P_WEXIT ("E" in ps stat) marks an exiting process whose group already rejects signals.
  if (stat.startsWith("Z") || (process.platform === "darwin" && stat.includes("E"))) return ZOMBIE;
  if (start.length === 0) return undefined;
  return `${utc ? UTC : ""}${start.join(" ")}`;
};

/**
 * Whether the process table lists `pid`: false when it was read and holds no such row, undefined
 * when it could not be read. A leader that exited is unlisted on macOS before it is reaped, while
 * `kill(pid, 0)` still answers for it (code-yeongyu/fap-drivers#3).
 */
export const isListed = async (pid: number): Promise<boolean | undefined> => {
  const root = procRoot();
  if (existsSync(`${root}/self/stat`)) return existsSync(`${root}/${pid}`);
  try {
    const child = Bun.spawn(["ps", "-o", "pid=", "-p", String(pid)], {
      env: { PATH: machineEnv()["PATH"] ?? "/bin:/usr/bin", LC_ALL: "C" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    // `ps -p` exits 1 with nothing printed for a pid it does not list; any other exit is a failure.
    if (text.trim() !== "") return true;
    return code === 1 ? false : undefined;
  } catch (error) {
    if (isRecord(error) && typeof error["code"] === "string") return undefined;
    throw error;
  }
};

const readStart = async (pid: number, method: Method, recording: boolean) => {
  if (method !== "kernel") return askPs(pid, method === "utc");
  const root = procRoot();
  if (existsSync(`${root}/self/stat`)) return readProc(root, pid);
  return recording ? askPs(pid, true) : undefined;
};

// One reading of the processes: within `run` each pid's start is read once, however many records
// name it. It lasts one observation, or one call that does not wait: the next reading reads again,
// so a process that exits or is reaped between observations is seen gone by the next one. A call
// that waits and then looks again, or is about to signal a process it identified, takes a fresh
// reading for that look (`freshReading`).
const reading = new AsyncLocalStorage<Map<string, Promise<string | undefined>>>();
export const oneReading = <T>(run: () => Promise<T>): Promise<T> =>
  reading.getStore() === undefined ? reading.run(new Map(), run) : run();
export const freshReading = <T>(run: () => Promise<T>): Promise<T> => reading.run(new Map(), run);

// A pid's start, or undefined when it cannot be read. A `ps` that cannot be started or a stat
// file that cannot be read (none on PATH, not executable, no process or descriptor to spare:
// every failure of the system call, which is what carries a code) is the same answer as a `ps`
// that exits nonzero. Neither says the process is gone, so the lookup never throws and its
// caller decides.
const lookUp = async (pid: number, method: Method, recording: boolean) => {
  try {
    return await readStart(pid, method, recording);
  } catch (error) {
    if (isRecord(error) && typeof error["code"] === "string") return undefined;
    throw error;
  }
};

export const processStart = (pid: number, recorded?: string): Promise<string | undefined> => {
  const method = methodOf(recorded);
  const recording = recorded === undefined;
  const memo = reading.getStore();
  if (memo === undefined) return lookUp(pid, method, recording);
  const key = `${pid}:${method}:${recording ? "record" : "verify"}`;
  const known = memo.get(key) ?? lookUp(pid, method, recording);
  memo.set(key, known);
  return known;
};

export const OWN_START_ATTEMPTS = 4;
export const OWN_START_BACKOFF_MS = 25;

export type StartReadOptions = {
  readonly attempts?: number;
  readonly backoffMs?: number;
  readonly clock?: Clock;
  readonly read?: (pid: number) => Promise<string | undefined>;
  readonly alive?: (pid: number) => boolean;
};

/**
 * Reads `pid`'s start time with bounded retries so transient lookup failures settle; stops early
 * once `pid` exits.
 */
export const readProcessStart = async (
  pid: number,
  options: StartReadOptions = {},
): Promise<string | undefined> => {
  const attempts = Math.max(1, options.attempts ?? OWN_START_ATTEMPTS);
  const backoffMs = Math.max(0, options.backoffMs ?? OWN_START_BACKOFF_MS);
  const clock = options.clock ?? systemClock;
  const read = options.read ?? ((id: number) => freshReading(() => processStart(id)));
  const alive = options.alive ?? isAlive;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const started = await read(pid);
    if (started !== undefined) return started;
    if (attempt === attempts || !alive(pid)) return undefined;
    await clock.after(backoffMs * attempt);
  }
  return undefined;
};

/** Requires this process's own start time so callers never write an unidentifiable PID-only lock. */
export const requireOwnStart = async (options: StartReadOptions = {}): Promise<string> => {
  const started = await readProcessStart(process.pid, options);
  if (started === undefined || started === ZOMBIE) {
    throw new Refusal(
      "unsupported",
      `Cannot read start time for PID ${process.pid}; refusing to write an unidentifiable PID-only lock.`,
      { details: { reason: "process_start_unreadable" } },
    );
  }
  return started;
};

/** Whether `pid` still is the process that started at `started_at`. */
export type Identity = "same" | "gone" | "unknown";

// A start as it can be compared: the kernel's (boot id, ticks since that boot) or an instant
// read from `ps`, in UTC or (an earlier version's record) as local wall-clock fields.
type Start =
  | { readonly kind: "kernel"; readonly boot: string; readonly ticks: number }
  | { readonly kind: "utc" | "local"; readonly at: number };

const DAYS = "SunMonTueWedThuFriSat";
const MONTHS = "JanFebMarAprMayJunJulAugSepOctNovDec";
// `ps -o lstart` in the C locale, "Mon Nov 23 10:00:00 2026", read as wall-clock fields. Only a
// date that exists, on the weekday it names, in a year a process here can have started (1970 up to
// next year), is an instant: anything else is no start.
const instant = (lstart: string): number | undefined => {
  const parts = /^(\w{3})\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(
    lstart.trim(),
  );
  if (parts === null) return undefined;
  const [, day = "", month = "", ...fields] = parts;
  const [date = 0, hour = 0, minute = 0, second = 0, year = 0] = fields.map(Number);
  const monthAt = MONTHS.indexOf(month);
  if (monthAt < 0 || monthAt % 3 !== 0 || hour > 23 || minute > 59 || second > 59) return undefined;
  const at = Date.UTC(year, monthAt / 3, date, hour, minute, second);
  const read = new Date(at);
  const exists = read.getUTCMonth() === monthAt / 3 && read.getUTCDate() === date;
  const plausible = year >= 1970 && year <= new Date().getUTCFullYear() + 1;
  return exists && plausible && DAYS.indexOf(day) === read.getUTCDay() * 3 ? at : undefined;
};

// The kernel's form, read losslessly: the boot's id as the kernel writes it (a lowercase UUID) and
// a tick count that is a plain non-negative integer a number holds exactly. Nothing else follows.
const KERNEL =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(0|[1-9][0-9]{0,15})$/;

const parseStart = (text: string): Start | undefined => {
  if (text.startsWith(BOOT)) {
    const [, boot, digits] = KERNEL.exec(text.slice(BOOT.length)) ?? [];
    const ticks = Number(digits);
    return boot === undefined || !Number.isSafeInteger(ticks)
      ? undefined
      : { kind: "kernel", boot, ticks };
  }
  const utc = text.startsWith(UTC);
  const at = instant(utc ? text.slice(UTC.length) : text);
  return at === undefined ? undefined : { kind: utc ? "utc" : "local", at };
};

// Two local-time readings may differ by as much as two zones can (26 h) when only the machine's
// zone changed between them: within that spread they prove nothing.
const ZONE_SPREAD_MS = 26 * 3_600_000;

// The one decision on a live pid's start. A reused pid is decided only when both values are valid
// starts of one kind that differ beyond that kind's tolerance (none for the kernel's or a UTC
// start, the zone spread for a local one); equal valid starts are the same process. Every other
// pair (a missing or unreadable value, a placeholder, a known prefix with a bad payload, a date
// that does not exist, two kinds) proves nothing: unknown, so the pid keeps what it holds.
export const compareStarts = (read: string | undefined, recorded: string | undefined): Identity => {
  const now = read === undefined ? undefined : parseStart(read);
  const then = recorded === undefined ? undefined : parseStart(recorded);
  if (now === undefined || then === undefined || now.kind !== then.kind) return "unknown";
  if (now.kind === "kernel" && then.kind === "kernel") {
    return now.boot === then.boot && now.ticks === then.ticks ? "same" : "gone";
  }
  if (now.kind === "kernel" || then.kind === "kernel") return "unknown";
  if (now.at === then.at) return "same";
  return now.kind === "utc" || Math.abs(now.at - then.at) > ZONE_SPREAD_MS ? "gone" : "unknown";
};

// A pid is gone when it is dead or a zombie (it runs nothing and holds nothing), whatever was
// recorded; a lookup that fails because the process ended under it is told apart by asking again
// whether it lives. A pid that lives is judged by compareStarts alone, and one it cannot identify
// fails closed: it keeps what its record says it holds. A contender loses its claim to that lock,
// a close answers `turn_running` for a turn it has open, and its harness is left alone.
export const identify = async (
  pid: number,
  started_at: string | undefined,
  liveness: Liveness = processLiveness,
): Promise<Identity> => {
  if (!liveness.alive(pid)) return "gone";
  const started = await liveness.startedAt(pid, started_at);
  if (started === ZOMBIE) return "gone";
  if (started === undefined && !liveness.alive(pid)) return "gone";
  return compareStarts(started, started_at);
};

/** True only on positive evidence: the pid lives and started when the record says it did. */
export const isSameProcess = async (
  pid: number,
  started_at: string | undefined,
  liveness: Liveness = processLiveness,
): Promise<boolean> => (await identify(pid, started_at, liveness)) === "same";

export const processLiveness: Liveness = { alive: isAlive, startedAt: processStart, now: Date.now };
