import { appendFileSync, closeSync, statSync, writeSync } from "node:fs";
import { hiddenValues } from "./mcp-servers.ts";
import { join } from "node:path";
import type { ChildExit, ChildHandle, SpawnCommand, Stdin } from "../driver/contract.ts";
import { ANCHOR_FD, ENV_FD } from "./exec-harness.ts";
import { hasCode } from "./files.ts";
import { privatePipe } from "./private-pipe.ts";
import { freshReading, isAlive, processStart, ZOMBIE } from "./process-identity.ts";
import { maskedTail, redactInto } from "./masked-tail.ts";
import { HIDDEN, lineRedactor } from "./redact.ts";
import { appendTextSync, contentNames } from "./publication.ts";
import { assertNever } from "./result.ts";
import { tailFile } from "./tail.ts";

export type ChildFiles = {
  /** Only the owning runner writes these logs, never a child it may outlive. */
  readonly stdout: string;
  readonly stderr: string;
  /** Called with each stdout line the moment the core reads it. */
  readonly onLine: (line: string) => void;
  /** Values that must reach none of the child's logs: hidden on the way (redact.ts). */
  readonly handed?: Readonly<Record<string, string>>;
  readonly secretNames?: ReadonlySet<string>;
};

export type Spawned = ChildHandle & { readonly drained: Promise<void> };

type Signal = "SIGINT" | "SIGTERM" | "SIGKILL";

/** Sends a signal as process.kill does: to a pid, or to a process group when `target` is negative. */
export type Kill = (target: number, signal: Signal) => void;

const systemKill: Kill = (target, signal) => {
  process.kill(target, signal);
};

// A target that is already gone is not an error.
const send = (kill: Kill, target: number, signal: Signal): void => {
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
const endingRefusal = (error: unknown, leaderExited: boolean): boolean =>
  leaderExited && hasCode(error, "EPERM");

/** What the system answers about the processes this one started: signals, and whether a leader exited. */
export type Processes = {
  readonly kill: Kill;
  /** True once the process has exited, reaped or not: gone from the table, or only a zombie in it. */
  readonly leaderExited: (pid: number) => Promise<boolean>;
};

export const systemProcesses: Processes = {
  kill: systemKill,
  leaderExited: async (pid) =>
    !isAlive(pid) || (await freshReading(() => processStart(pid))) === ZOMBIE,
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

const stdinOf = (stdin: Stdin): "ignore" | "pipe" | Blob => {
  switch (stdin.kind) {
    case "ignore":
      return "ignore";
    case "pipe":
      return "pipe";
    case "text":
      return new Blob([stdin.text]);
    default:
      return assertNever(stdin);
  }
};

// exec-harness.ts leads the new process group, leaves one process of ours in it (the anchor) and
// then becomes the harness, which so keeps the pid its caller is handed. The anchor lives until
// this process kills the group, closes the anchor's pipe or dies. A group's id can be given to
// another group only once its last member is gone, so while the anchor lives the id is still
// this group's, whether or not the harness has been reaped.
export const EXEC_HARNESS = join(import.meta.dir, "exec-harness.ts");

const isPipeClosed = (error: unknown): boolean =>
  hasCode(error, "EPIPE") || hasCode(error, "ECONNRESET");

// The environment goes over a pipe, never an argv, and only whole: after a write that failed
// the text does not parse, and exec-harness.ts then starts nothing and says so by its exit. One
// that ended before it read anything has said so the same way. The pipe takes a few kilobytes
// at a time, and of Bun's writers only the sink carries on where a short write stopped
// (measured on Bun 1.4.5: Bun.write starts over and sends the first part twice).
// A pipe the harness side closed is the harness's own failure, which it reports itself (exit
// 126). Any other failure is this side's, so it is handed to `failed`, which records it where the
// turn's error is read from; nothing is left for the runner as an unhandled rejection.
export const sendEnv = async (
  fd: number,
  env: SpawnCommand["env"],
  failed: (error: Error) => void,
): Promise<void> => {
  try {
    const sink = Bun.file(fd).writer();
    await sink.write(JSON.stringify(env));
    await sink.end();
  } catch (error) {
    if (!isPipeClosed(error)) failed(error instanceof Error ? error : new Error(String(error)));
  }
  try {
    closeSync(fd);
  } catch (error) {
    // A descriptor the failed write already lost has nothing left to close.
    if (!hasCode(error, "EBADF")) throw error;
  }
};

type Group = { readonly signal: (signal: Signal) => void };

const ENDED: Group = { signal: () => undefined };

// Every group this process started, by its id. An ended one stays listed: a caller that still
// holds the pid must not reach whoever was given that id since.
const groups = new Map<number, Group>();

// Detached, so the child leads its own process group and a negative pid reaches it and
// everything it started.
export const spawnChild = (
  command: SpawnCommand,
  files: ChildFiles,
  kill: Kill = systemKill,
): Spawned => {
  const [binary, ...args] = command.argv;
  if (binary === undefined) throw new TypeError("a spawn command needs a binary");
  // exec-harness.ts would report a binary it cannot run, or a folder it cannot enter, only
  // through its exit code, after the spawn. It is handed the file found here, because execve
  // searches no PATH.
  const file = Bun.which(binary, { PATH: command.env["PATH"] ?? "", cwd: command.cwd });
  if (file === null) throw new Error(`${binary} is not an executable file`);
  if (statSync(command.cwd, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(`${command.cwd} is not a folder`);
  }
  // A dead runner closes the read ends. Even before a pid is recorded the child has
  // no descriptor that can change the thread.
  // The runner itself runs under bun, so its own executable starts exec-harness.ts. The `bun` on
  // PATH may be a shim (mise, asdf, a test gate) that cannot run in the empty environment this
  // process gets.
  const launch = [process.execPath, EXEC_HARNESS, command.cwd, file, binary, ...args];
  const names = contentNames(files.handed ?? {}, launch, false, files.secretNames);
  if (names.length > 0 || launch.some((arg) => arg.includes(HIDDEN)))
    throw new Error(`argv_handed: unsafe command line (${names.join(", ")})`);
  appendTextSync(files.stdout, "");
  appendTextSync(files.stderr, "");
  const hide = hiddenValues(files.handed ?? {}, files.secretNames);
  const hiding = hide.some((value) => value !== "");
  // With values to hide, stdout comes over a private pipe and its frames are masked before they
  // are stored, so the turn reads, keeps and answers only masked frames (private-pipe.ts says
  // why the child's exit is still seen at once).
  const out = hiding ? privatePipe() : undefined;
  const child = (() => {
    try {
      return Bun.spawn(launch, {
        cwd: import.meta.dir,
        env: {},
        stdio: [stdinOf(command.stdin), out?.writer ?? "pipe", "pipe", "pipe", "pipe"],
        detached: true,
      });
    } finally {
      out?.closeWriter();
    }
  })();
  const anchor = child.stdio[ANCHOR_FD];
  const envPipe = child.stdio[ENV_FD];
  let diagnostic = "";
  const sent =
    typeof envPipe === "number"
      ? sendEnv(envPipe, command.env, (error) => {
          // The harness cannot start without its environment: say why, and end what was started.
          diagnostic = `could not hand the harness its environment: ${error.message}\n`;
          send(kill, -child.pid, "SIGKILL");
        })
      : Promise.resolve();
  const errors = child.stderr;
  async function* diagnostics(): AsyncGenerator<Uint8Array | string> {
    if (errors instanceof ReadableStream) yield* errors;
    await sent;
    if (diagnostic !== "") yield diagnostic;
  }
  // A byte the pipe takes shows that a process still holds its other end, which only the anchor
  // does once the harness runs. A pipe whose other end is gone refuses it either way.
  const anchored = (): boolean => {
    if (typeof anchor !== "number") return false;
    try {
      writeSync(anchor, ".");
      return true;
    } catch (error) {
      if (isPipeClosed(error)) return false;
      throw error;
    }
  };
  // The group is signalled only while a member this process accounts for holds its id: the
  // anchor, or the harness itself until it has been reaped. Otherwise the id may already be
  // someone else's and nothing is sent.
  const group: Group = {
    signal: (signal) => {
      const reaped = child.exitCode !== null || child.signalCode !== null;
      if (!anchored() && reaped) return;
      try {
        send(kill, -child.pid, signal);
      } catch (error) {
        // Its end is not the turn's failure.
        if (endingRefusal(error, reaped)) return;
        throw error;
      }
    },
  };
  groups.set(child.pid, group);
  // A process the harness left in its group has no owner once the harness is gone, so the group
  // is ended before anyone learns the harness exited. That is the last signal it is ever sent.
  const exited: Promise<ChildExit> = child.exited.then((code) => {
    group.signal("SIGKILL");
    if (groups.get(child.pid) === group) groups.set(child.pid, ENDED);
    if (typeof anchor === "number") closeSync(anchor);
    const signal = child.signalCode;
    return signal === null ? { code, signal: null } : { code: null, signal: String(signal) };
  });
  const copy = async (pipe: AsyncIterable<Uint8Array | string>, path: string) => {
    for await (const bytes of pipe) appendFileSync(path, bytes);
  };
  // A failed sink must end the producer, but is not evidence that the other pipe
  // is empty or that the process exited. Publish the error only after all three.
  const guarded = (p: Promise<void>) =>
    p.catch((error: unknown) => {
      // A pipe can fail after exit, when the anchor descriptor is already closed.
      if (groups.get(child.pid) === group) group.signal("SIGKILL");
      throw error;
    });
  // With handed values the driver consumes only masked lines, and only masked text is kept;
  // otherwise the runner copies what the child wrote and tails its copy.
  const encoded = out === undefined ? undefined : command.encoded?.(hide);
  const masked =
    out === undefined
      ? undefined
      : maskedTail(out.reader, files.stdout, files.onLine, hide, encoded);
  const output = child.stdout;
  const copied =
    masked?.drained ??
    (output instanceof ReadableStream ? copy(output, files.stdout) : Promise.resolve());
  const logged = hiding
    ? redactInto(diagnostics(), files.stderr, lineRedactor(hide))
    : copy(diagnostics(), files.stderr);
  const done = Promise.allSettled([
    exited,
    guarded(copied),
    guarded(logged),
    guarded(sent),
  ] as const).then((results) => {
    for (const result of results) if (result.status === "rejected") throw result.reason;
    return exited;
  });
  const tail = masked ?? tailFile(files.stdout, done, files.onLine);
  const sink = command.stdin.kind === "pipe" ? child.stdin : undefined;
  return {
    pid: child.pid,
    exited: done,
    stdin:
      sink === undefined || typeof sink === "number"
        ? undefined
        : {
            write: (text) => {
              void sink.write(text);
              void sink.flush();
            },
            end: () => {
              void sink.end();
            },
          },
    lines: tail.lines,
    ...(encoded === undefined || masked === undefined
      ? {}
      : { turn: encoded.turn, flush: masked.flush }),
    drained: Promise.all([tail.drained, logged]).then(() => undefined),
    // A spent conversation child's empty stderr log is removed (lifetime.ts); gone means empty.
    stderr: async () => {
      await logged;
      try {
        return await Bun.file(files.stderr).text();
      } catch (error) {
        if (hasCode(error, "ENOENT")) return "";
        throw error;
      }
    },
  };
};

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

/** Signals one process; one that is already gone is not an error. */
export const signalProcess = (pid: number, signal: Signal): void => {
  send(systemKill, pid, signal);
};
