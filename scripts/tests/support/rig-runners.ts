import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { isRecord } from "../../src/core/disk/files.ts";
import { bellSocket } from "../../src/core/thread-store/inbox-bell.ts";
import { parseFacts } from "../../src/conformance/protocol.ts";
import { identifyRecords } from "./rig-identity.ts";
import { safeSignal } from "./safe-signal.ts";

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

const RUNNER = join(import.meta.dir, "..", "..", "src", "core", "turn-runner", "runner.ts");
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

type ProcessRecord = {
  readonly pid: number;
  readonly started_at?: string;
  readonly kind: "lock" | "terminal" | "fake";
};

const recorded = (base: string): ProcessRecord[] =>
  listed(base)
    .filter((path) => RUNNER_FILE.test(path))
    .flatMap((path) => {
      try {
        const json: unknown = JSON.parse(readFileSync(join(base, path), "utf8"));
        if (!isRecord(json)) return [];
        const { pid, started_at } = json;
        if (typeof pid !== "number") return [];
        return [{ pid, kind: "lock", ...(typeof started_at === "string" ? { started_at } : {}) }];
      } catch (error) {
        if (error instanceof SyntaxError || hasCode(error, "ENOENT")) return [];
        throw error;
      }
    });

// A conformance bench under the rig records every agent it starts (`launch`) and every process
// it starts to read a model list (`probe`) in its facts.ndjson; a bench's own close ends them, and
// one never closed (a test timed out first) leaves them to the rig. One that ran inside its
// runner is the runner's, ended as that.
const FACTS_FILE = /(?:^|\/)facts\.ndjson$/;
const benchAgents = (base: string): ProcessRecord[] =>
  listed(base)
    .filter((path) => FACTS_FILE.test(path))
    .flatMap((path) => {
      try {
        return parseFacts(readFileSync(join(base, path), "utf8"));
      } catch (error) {
        if (hasCode(error, "ENOENT")) return [];
        throw error;
      }
    })
    .flatMap((fact) =>
      (fact.kind === "launch" && fact.in_process !== true) || fact.kind === "probe"
        ? [
            {
              pid: fact.pid,
              kind: "fake" as const,
              ...(fact.started_at === undefined ? {} : { started_at: fact.started_at }),
            },
          ]
        : [],
    );

const commandOf = (pid: number): string => {
  const ps = Bun.spawnSync(["ps", "-ww", "-o", "args=", "-p", String(pid)], {
    timeout: EXIT_WAIT_MS,
    env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin", LC_ALL: "C" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  return ps.exitCode === 0 && ps.exitedDueToTimeout !== true ? ps.stdout.toString().trim() : "";
};

const alive = (pid: number): boolean => {
  try {
    safeSignal(pid, 0);
    return true;
  } catch (error) {
    if (hasCode(error, "ESRCH")) return false;
    throw error;
  }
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
    timeout: EXIT_WAIT_MS,
    env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin", LC_ALL: "C" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  return (
    ps.exitCode === 0 &&
    ps.exitedDueToTimeout !== true &&
    ps.stdout.toString().trim().startsWith("Z")
  );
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

/** Whether `pid` is seen to exit (or was already gone) within the bounded wait, without signalling it. */
export const seenToExit = (pid: number): boolean => exited(pid);

/** Ends `pid`: true once it is seen to have exited, or was already gone. */
export const endProcess = (pid: number): boolean => {
  try {
    safeSignal(pid, "SIGKILL");
  } catch (error) {
    if (hasCode(error, "ESRCH")) return true;
    throw error;
  }
  return exited(pid);
};

/** The sockets of the bells under `base`, which a runner ended by the rig never took down. */
export const bellSockets = (base: string): string[] =>
  listed(base).flatMap((path) => {
    const bell = /(?:^|\/)turns\/\.(inbox|controls)$/.exec(path)?.[1];
    if (bell !== "inbox" && bell !== "controls") return [];
    return bellSocket(join(base, path, "..", ".."), bell) ?? [];
  });

/** Ends owned processes and keeps any PID the rig could not confirm gone. */
export const endRunners = (
  base: string,
  fakes: readonly ProcessRecord[],
): { unconfirmed: number[]; leaked: number[] } => {
  const byPid = Map.groupBy([...fakes, ...recorded(base), ...benchAgents(base)], ({ pid }) => pid);
  const checks = identifyRecords(
    new Map([...byPid].map(([pid, records]) => [pid, records.map((record) => record.started_at)])),
  );
  const unconfirmed: number[] = [];
  const leaked: number[] = [];
  for (const [pid, records] of byPid) {
    // Some tests run the SDK inline or use their own PID to model a live holder.
    if (pid === process.pid && records.every(({ kind }) => kind === "lock")) continue;
    const verdicts = checks.get(pid);
    if (verdicts?.every((result) => result === "gone") === true) continue;
    const matching = records.filter((_record, at) => verdicts?.[at] === "same");
    if (matching.length === 0) {
      unconfirmed.push(pid);
      continue;
    }
    if (matching.every(({ kind }) => kind === "lock")) {
      // Lock contents alone do not prove ownership. A known foreign command may not be signalled.
      const command = commandOf(pid);
      if (command === "" || command === "?") {
        if (!gone(pid)) unconfirmed.push(pid);
        continue;
      }
      if (!command.includes(RUNNER) || !command.includes(`${base}/`)) {
        if (verdicts?.includes("unknown") === true) unconfirmed.push(pid);
        continue;
      }
    }
    if (!endProcess(pid)) unconfirmed.push(pid);
    if (
      matching.some(({ kind }) => kind === "fake") &&
      !matching.some(({ kind }) => kind === "terminal")
    )
      leaked.push(pid);
  }
  return { unconfirmed, leaked };
};
