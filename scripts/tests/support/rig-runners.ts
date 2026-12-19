import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { startOf } from "../../src/conformance/protocol.ts";
import { isRecord } from "../../src/core/files.ts";

// Ending the processes a test rig owns before its folder is removed. A runner is the rig's only
// when its lock or seat under the rig names its pid, its start time is the one recorded there,
// and its command line runs the SDK's runner on a path inside the rig: a matching record alone
// proves nothing about who started the process. One that is gone when signalled counts as gone,
// and one that was signalled is waited for until it has exited, through the system's own exit
// notification (a pidfd on Linux, caffeinate -w on macOS), never by looking again and again; a
// process already gone (ESRCH) or a zombie (one that has exited and waits to be reaped) counts as
// exited on one look. What cannot be observed is never taken for gone: a recorded process still
// alive whose identity or state cannot be read, and a wait that cannot confirm an exit, are
// reported to the caller, which then keeps the folder and fails.

const RUNNER = join(import.meta.dir, "..", "..", "src", "core", "runner.ts");
const RUNNER_FILE = /(?:^|\/)runner\.\d+(?:\.seat)?\.json$/;
const EXIT_WAIT_MS = 10_000;

const hasCode = (error: unknown, code: string): boolean =>
  error instanceof Error && "code" in error && error.code === code;

// A folder a runner removes while the tree is listed (an old lock pruned) is listed again once.
const listed = (base: string): string[] => {
  try {
    return readdirSync(base, { recursive: true }).map(String);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    return readdirSync(base, { recursive: true }).map(String);
  }
};

// A lock with no start time is kept as one: its live pid cannot be told from a stranger's.
const recorded = (
  base: string,
): { readonly pid: number; readonly started_at: string | undefined }[] =>
  listed(base)
    .filter((path) => RUNNER_FILE.test(path))
    .flatMap((path) => {
      try {
        const json: unknown = JSON.parse(readFileSync(join(base, path), "utf8"));
        if (!isRecord(json)) return [];
        const { pid, started_at } = json;
        if (typeof pid !== "number") return [];
        return [{ pid, started_at: typeof started_at === "string" ? started_at : undefined }];
      } catch (error) {
        if (error instanceof SyntaxError || hasCode(error, "ENOENT")) return [];
        throw error;
      }
    });

// Start times as `ps` prints them, with runs of spaces as one: a lock keeps them so.
const sameTime = (read: string, kept: string): boolean =>
  read.replace(/\s+/g, " ") === kept.replace(/\s+/g, " ");

const commandOf = (pid: number): string => {
  const ps = Bun.spawnSync(["ps", "-ww", "-o", "args=", "-p", String(pid)], {
    env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin", LC_ALL: "C" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  return ps.exitCode === 0 ? ps.stdout.toString().trim() : "";
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (hasCode(error, "ESRCH")) return false;
    throw error;
  }
};

type Whose = "mine" | "other" | "unknown";

// Whether a process is the rig's runner, from one read of its start time and command line:
// "unknown" when it is alive and either cannot be read. Every record of the process is judged
// against that one read; one with no start time leaves a live process that no other record
// confirms unknown, neither ended nor ignored.
const owner = (base: string, pid: number, records: readonly (string | undefined)[]): Whose => {
  if (pid === process.pid || !alive(pid)) return "other";
  const started = startOf(pid);
  const command = commandOf(pid);
  if (started === undefined || command === "") return alive(pid) ? "unknown" : "other";
  const timed = records.some((kept) => kept !== undefined && sameTime(started, kept));
  if (timed && command.includes(RUNNER) && command.includes(`${base}/`)) return "mine";
  return records.includes(undefined) ? "unknown" : "other";
};

const linux = () =>
  dlopen("libc.so.6", {
    syscall: { args: [FFIType.i64, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    poll: { args: [FFIType.ptr, FFIType.u64, FFIType.i32], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
  });

const PIDFD_OPEN = 434;
const POLLIN = 1;

// One look: gone (no such process), or a zombie that runs nothing more. A state that cannot be
// read says nothing.
const gone = (pid: number): boolean => {
  if (!alive(pid)) return true;
  const ps = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], {
    env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin", LC_ALL: "C" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  return ps.exitCode === 0 && ps.stdout.toString().trim().startsWith("Z");
};

// Whether `pid` is seen to exit (or was already gone) within the wait.
const exited = (pid: number): boolean => {
  if (process.platform === "darwin") {
    const waited = Bun.spawnSync(["/usr/bin/caffeinate", "-w", String(pid)], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: EXIT_WAIT_MS,
    });
    return (waited.exitCode === 0 && waited.exitedDueToTimeout !== true) || gone(pid);
  }
  const libc = linux();
  try {
    const fd = libc.symbols.syscall(PIDFD_OPEN, pid, 0);
    if (fd < 0) return gone(pid);
    try {
      const entry = new Uint8Array(8);
      const view = new DataView(entry.buffer);
      view.setInt32(0, fd, true);
      view.setInt16(4, POLLIN, true);
      return libc.symbols.poll(ptr(entry), 1, EXIT_WAIT_MS) > 0;
    } finally {
      libc.symbols.close(fd);
    }
  } finally {
    libc.close();
  }
};

/** Ends `pid`: true once it is seen to have exited, or was already gone. */
export const endProcess = (pid: number): boolean => {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (hasCode(error, "ESRCH")) return true;
    throw error;
  }
  return exited(pid);
};

/** Ends every runner under `base` the rig owns; returns those not seen to exit. */
export const endRunners = (base: string): number[] => {
  // Every generation's record of a pid is kept, so an older one never hides the current one.
  const byPid = new Map<number, (string | undefined)[]>();
  for (const { pid, started_at } of recorded(base)) {
    byPid.set(pid, [...(byPid.get(pid) ?? []), started_at]);
  }
  const unconfirmed: number[] = [];
  for (const [pid, records] of byPid) {
    const whose = owner(base, pid, records);
    if (whose === "unknown") unconfirmed.push(pid);
    if (whose === "mine" && !endProcess(pid)) unconfirmed.push(pid);
  }
  return unconfirmed;
};
