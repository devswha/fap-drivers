import { join } from "node:path";
import { signalGroup } from "../core/child.ts";
import { childEnv, type Settings } from "../core/env.ts";
import { CorruptStateError, hasCode, isRecord, readJson } from "../core/files.ts";
import { Refusal } from "../core/result.ts";
import { quote, transportOf } from "../device/reach.ts";
import { REMOTE_CLI, TOOL_PATH } from "./exec.ts";
import { linesOf, type Pipe, type PipeProvider } from "./pipe.ts";

// The pipes this machine can hold to another one: ssh, or a command configured for the device in
// ~/.config/omo-harness/links.json. Each runs `link serve` on the device and is private to it, so
// what a caller hands over in connect({ env }) may cross it. herdr-core has none: it hands back a
// command's output only once the command has exited.

const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
// Enough of stderr to tell a skill without `link serve` (its usage) from any other early exit.
const STDERR_KEPT = 4096;

// Built when a pipe opens, never at import: exec.ts may still be loading then (it reaches this
// module back through the op registry). ssh hands the far end's login shell one line to read,
// and that shell need not be a POSIX one (fish, csh); wrapped in `sh -c`, the PATH assignment and
// the exec read the same under any of them, as every per-call command is (device/reach.ts argvOf).
const linkServe = (): string => `sh -c ${quote(`${TOOL_PATH}; exec bun ${REMOTE_CLI} link serve`)}`;

const linksPath = (settings: Settings): string =>
  join(settings.home, ".config", "omo-harness", "links.json");

const programMissing = (program: string): Refusal =>
  new Refusal("unsupported", `${program} is not on PATH.`, {
    details: { reason: "program_missing", program },
  });

const linksInvalid = (path: string, device: string, problem: string): Refusal =>
  new Refusal("unsupported", `${path} cannot be read for ${device}: ${problem}.`, {
    next_action: `Make "${device}".pipe in ${path} a list of the command's words, or remove it.`,
    details: { device, reason: "links_invalid" },
  });

async function* counted(
  chunks: AsyncIterable<Uint8Array>,
  count: (bytes: number) => void,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of chunks) {
    count(chunk.byteLength);
    yield chunk;
  }
}

const headOf = async (chunks: AsyncIterable<Uint8Array>): Promise<string> => {
  const decoder = new TextDecoder();
  let head = "";
  for await (const chunk of chunks) {
    if (head.length < STDERR_KEPT) head += decoder.decode(chunk, { stream: true });
  }
  return head.slice(0, STDERR_KEPT);
};

/**
 * `argv` as a process whose stdin and stdout are the pipe; it leads its own process group, which
 * `signal` ends (a test hands in what the system answers).
 */
export const processPipe = (
  settings: Settings,
  argv: readonly string[],
  signal: typeof signalGroup = signalGroup,
): Pipe => {
  const [program = "", ...args] = argv;
  const found = Bun.which(program, { PATH: settings.env["PATH"] ?? "" });
  if (found === null) throw programMissing(program);
  const child = Bun.spawn([found, ...args], {
    env: childEnv(settings.env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  child.unref();
  let closed = false;
  let stdoutBytes = 0;
  const { promise: drained, resolve: drain } = Promise.withResolvers<void>();
  async function* chunks(): AsyncGenerator<Uint8Array> {
    try {
      yield* counted(child.stdout, (bytes) => (stdoutBytes += bytes));
    } finally {
      drain();
    }
  }
  const stderr = headOf(child.stderr);
  const ended = Promise.all([child.exited, stderr, drained]).then(([code, text]) => ({
    code,
    stdout_bytes: stdoutBytes,
    stderr: text,
  }));
  const running = (): boolean => child.exitCode === null && child.signalCode === null;
  return {
    write: async (line) => {
      if (closed || !running()) throw new Error("The pipe has ended.");
      await child.stdin.write(`${line}\n`);
      await child.stdin.flush();
    },
    lines: linesOf(chunks()),
    close: async () => {
      if (!closed) {
        closed = true;
        await child.stdin.end();
        // The far end may still be answering; the whole group goes, the way a dropped
        // connection ends it, so nothing it started outlives the pipe. The group's id is this
        // child's until the child is reaped, so it is signalled only before then.
        if (running()) {
          try {
            signal(child.pid, "SIGTERM");
          } catch (error) {
            // A far end that exited on its own (a skill without `link serve`, a reach that
            // failed) is not reaped yet when its output ends, so its group holds only exited
            // processes. macOS refuses to signal such a group (EPERM) where Linux takes it: the
            // group is ending either way, and its leader's exit is awaited below.
            if (!hasCode(error, "EPERM")) throw error;
          }
        }
      }
      await child.exited;
    },
    ended,
    hold: (busy) => {
      if (busy) child.ref();
      else child.unref();
    },
  };
};

/** `link serve` on the device over ssh, its login shell given the same PATH as every call. */
const sshProvider = (settings: Settings): PipeProvider => ({
  name: "ssh",
  private: true,
  open: (device) =>
    Promise.resolve(processPipe(settings, ["ssh", ...SSH_OPTIONS, device, linkServe()])),
});

/** The command configured for `device` under `<device>.pipe` in links.json, if there is one. */
const configuredCommand = async (
  settings: Settings,
  device: string,
): Promise<readonly string[] | undefined> => {
  const path = linksPath(settings);
  let links;
  try {
    links = await readJson(path);
  } catch (error) {
    if (error instanceof CorruptStateError || hasCode(error, "EISDIR"))
      throw linksInvalid(path, device, "it is not a JSON object");
    throw error;
  }
  if (links === undefined) return undefined;
  const entry = links[device];
  if (entry === undefined) return undefined;
  const pipe = isRecord(entry) ? entry["pipe"] : undefined;
  if (pipe === undefined) return undefined;
  if (
    !Array.isArray(pipe) ||
    pipe.length === 0 ||
    !pipe.every((word: unknown): word is string => typeof word === "string" && word !== "")
  )
    throw linksInvalid(path, device, "its pipe is not a list of words");
  return pipe;
};

const commandProvider = (settings: Settings, argv: readonly string[]): PipeProvider => ({
  name: "command",
  private: true,
  open: () => Promise.resolve(processPipe(settings, argv)),
});

/** Whether `hc` or `ssh` can run a command on another machine, as the per-call route does. */
export const canRunCommand = (settings: Settings): boolean => {
  try {
    transportOf(settings);
    return true;
  } catch (error) {
    if (error instanceof Refusal) return false;
    throw error;
  }
};

/**
 * The pipe this caller would hold to `device`: the command links.json configures for it, else
 * ssh when that is the transport. Over herdr-core there is none.
 */
export const pipeProvider = async (
  settings: Settings,
  device: string,
): Promise<PipeProvider | undefined> => {
  const command = await configuredCommand(settings, device);
  if (command !== undefined) return commandProvider(settings, command);
  if (!canRunCommand(settings) || transportOf(settings) !== "ssh") return undefined;
  return sshProvider(settings);
};
