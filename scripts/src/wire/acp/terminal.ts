import { closeSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { EXEC_HARNESS, sendEnv } from "../../core/child.ts";
import { ANCHOR_FD, CWD_FROM_FD, END_GROUP_WITH_RUNNER, ENV_FD } from "../../core/exec-harness.ts";
import type { Subprocess } from "bun";
import { asNumber, asText, hasCode, isRecord, isSystemError, type Json } from "../../core/files.ts";
import { bytesRedactor, VALUE_START } from "../../core/redact.ts";
import type { VocabularyBody } from "../../core/vocabulary.ts";
import { ACP_ERRORS } from "./jsonrpc.ts";
import { openWithinDir, type StepHook } from "./open-within.ts";
import { place, systemCode, within } from "./roots.ts";
import { refusal, type Served } from "./served.ts";

// terminal/*, answered on the agent's machine. A command is started without a shell, as its argv,
// in a folder of the thread's root set, leading a process group of its own that also dies with the
// runner. Its output is kept up to the agent's byte limit, cut from its start at a character
// boundary, and told as `terminal_chunk` events of base64 bytes; a `terminal` event says the
// command, then its exit. Kill, release and close end the command and everything it started.

type Exit = { readonly exitCode: number | null; readonly signal: string | null };

type Terminal = {
  readonly proc: Subprocess<"ignore", "pipe", "pipe">;
  /** The runner's end of the guard's pipe; closing it ends the group. */
  readonly guard: number | undefined;
  ended: boolean;
  readonly limit: number | undefined;
  output: Buffer;
  truncated: boolean;
  exit?: Exit;
  readonly exited: Promise<Exit>;
};

export type Terminals = {
  readonly create: (params: Json) => Promise<Served>;
  readonly output: (params: Json) => Promise<Served>;
  /** `cancelled`: the agent withdrew its wait ($/cancel_request), answered -32800. */
  readonly wait: (params: Json, cancelled: AbortSignal) => Promise<Served>;
  readonly kill: (params: Json) => Promise<Served>;
  readonly release: (params: Json) => Promise<Served>;
  readonly close: () => Promise<void>;
};

export type TerminalHost = {
  readonly roots: readonly string[];
  /** The thread's cwd, where a command without its own starts. */
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  /** Values no stored chunk may hold: the runner's handed values, hidden before encoding. */
  readonly hide: readonly string[];
  readonly tell: (event: VocabularyBody) => void;
  readonly beforeOpen?: StepHook;
};

export const TERMINAL = {
  create: "terminal/create",
  output: "terminal/output",
  wait: "terminal/wait_for_exit",
  kill: "terminal/kill",
  release: "terminal/release",
} as const;
const CREATE = TERMINAL.create;
const invalid = (method: string, subject: string, reason: string): Served =>
  refusal(method, subject, ACP_ERRORS.invalid_params, reason);

// Bytes kept from the end, starting at a character's first byte (never a UTF-8 continuation byte).
const keepTail = (bytes: Buffer, limit: number): Buffer => {
  let cut = bytes.length - limit;
  while (cut < bytes.length && ((bytes[cut] ?? 0) & 0xc0) === 0x80) cut++;
  return bytes.subarray(cut);
};

// The command is started by the core's exec-harness.ts, which leads a process group of its own,
// leaves an anchor in it and then becomes the command with execve: no shell reads the agent's
// argv, and its environment goes over a pipe to execve unread. The anchor runs with an empty
// environment and reads a pipe whose other end only the runner holds; when the runner dies,
// however it dies, the read ends and the anchor kills the group.
const closeQuietly = (fd: number): void => {
  try {
    closeSync(fd);
  } catch (error) {
    if (!hasCode(error, "EBADF")) throw error;
  }
};

// A group already gone is not an error.
const killGroup = (pid: number): void => {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if (!hasCode(error, "ESRCH")) throw error;
  }
};

const envOf = (value: unknown): Record<string, string> =>
  Object.fromEntries(
    (Array.isArray(value) ? value.filter(isRecord) : []).flatMap((entry) => {
      const name = asText(entry["name"]);
      const given = asText(entry["value"]);
      return name === undefined || given === undefined ? [] : [[name, given]];
    }),
  );

export const openTerminals = (host: TerminalHost): Terminals => {
  const terminals = new Map<string, Terminal>();
  let made = 0;

  const folder = async (
    cwd: string | undefined,
  ): Promise<{ readonly path: string; readonly fd: number } | Served> => {
    const candidate = cwd ?? host.cwd;
    if (!isAbsolute(candidate)) return invalid(CREATE, candidate, "the cwd is not absolute");
    const placed = await place(host.roots, candidate);
    if (placed.kind === "refused") return invalid(CREATE, candidate, placed.reason);
    if (!placed.exists) return invalid(CREATE, candidate, "no such folder");
    try {
      const fd = await openWithinDir({
        root: placed.root,
        path: placed.path,
        inherit: true,
        within,
        ...(host.beforeOpen === undefined ? {} : { beforeOpen: host.beforeOpen }),
      });
      return { path: placed.path, fd };
    } catch (error) {
      if (hasCode(error, "ENOTDIR")) return invalid(CREATE, candidate, "not a folder");
      if (hasCode(error, "ENOENT")) return invalid(CREATE, candidate, "no such folder");
      if (isSystemError(error))
        return invalid(CREATE, candidate, `the folder cannot be used (${systemCode(error)})`);
      throw error;
    }
  };

  // A chunk event is base64, which no text masker reads, so the bytes are masked before they are
  // encoded, each stream on its own so a value cut between two reads is still found. The output
  // kept for terminal/output is those masked bytes too: a byte limit cutting a raw value's head
  // off would leave a tail no masker recognizes, which the agent could repeat into the log.
  const pump = async (id: string, terminal: Terminal, stream: ReadableStream<Uint8Array>) => {
    const redactor = bytesRedactor(host.hide);
    const kept = (bytes: Buffer) => {
      if (bytes.length === 0) return;
      const joined = Buffer.concat([terminal.output, bytes]);
      const over = terminal.limit !== undefined && joined.length > terminal.limit;
      terminal.output =
        over && terminal.limit !== undefined ? keepTail(joined, terminal.limit) : joined;
      terminal.truncated ||= over;
      // The bytes as they came, masked, base64 (the event's contract): output need not be UTF-8.
      host.tell({ kind: "terminal_chunk", terminal_id: id, data: bytes.toString("base64") });
    };
    for await (const chunk of stream) kept(redactor.push(chunk));
    // What is still held when the stream ends may begin a value: written as the mark, never in
    // part, once it matches at least 8 characters of one (or all of a shorter one); a shorter
    // match is taken as the output's own last characters (`printf v1.2.3`) and goes out as written.
    kept(redactor.close(VALUE_START));
  };

  const create = async (params: Json): Promise<Served> => {
    const command = asText(params["command"]) ?? "";
    if (command === "") return invalid(CREATE, "(none)", "no command");
    const args = Array.isArray(params["args"]) ? params["args"].map(String) : [];
    const opened = await folder(asText(params["cwd"]));
    if (!("fd" in opened)) return opened;
    const cwd = opened.path;
    const env = { ...host.env, ...envOf(params["env"]) };
    let proc: Subprocess<"ignore", "pipe", "pipe">;
    try {
      const file = Bun.which(command, { PATH: env["PATH"] ?? "", cwd });
      if (file === null) return invalid(CREATE, command, "no such command");
      proc = Bun.spawn(
        [
          process.execPath,
          EXEC_HARNESS,
          END_GROUP_WITH_RUNNER,
          CWD_FROM_FD,
          file,
          command,
          ...args,
        ],
        {
          cwd: dirname(EXEC_HARNESS),
          env: {},
          stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", opened.fd],
          detached: true,
        },
      );
    } catch (error) {
      return invalid(CREATE, command, `the command could not start (${String(error)})`);
    } finally {
      closeSync(opened.fd);
    }
    const guard = proc.stdio[ANCHOR_FD];
    const envPipe = proc.stdio[ENV_FD];
    if (typeof envPipe === "number")
      void sendEnv(envPipe, env, () => {
        // Without its environment the command never starts; its group is ended at once.
        killGroup(proc.pid);
      });
    const id = `terminal-${++made}`;
    host.tell({ kind: "terminal", terminal_id: id, command: [command, ...args].join(" "), cwd });
    const limit = asNumber(params["outputByteLimit"]);
    const { promise: exited, resolve } = Promise.withResolvers<Exit>();
    const terminal: Terminal = {
      proc,
      guard: typeof guard === "number" ? guard : undefined,
      ended: false,
      limit,
      output: Buffer.alloc(0),
      truncated: false,
      exited,
    };
    terminals.set(id, terminal);
    void pump(id, terminal, proc.stdout);
    void pump(id, terminal, proc.stderr);
    // The command's own exit ends it: a background child it left may hold its output open.
    void proc.exited.then(() => {
      const signal = proc.signalCode === null ? null : String(proc.signalCode);
      const exit: Exit = { exitCode: signal === null ? proc.exitCode : null, signal };
      terminal.exit = exit;
      host.tell({
        kind: "terminal",
        terminal_id: id,
        exit_status: { exit_code: exit.exitCode, signal: exit.signal },
      });
      resolve(exit);
    });
    return { result: { terminalId: id } };
  };

  const find = (method: string, params: Json): Terminal | Served => {
    const id = asText(params["terminalId"]) ?? "";
    return terminals.get(id) ?? invalid(method, id, "no such terminal");
  };

  // The group dies with every process in it, a background child included, and the guard's pipe
  // is closed so nothing of it is left to watch.
  // Ended once: a second kill, release or close sends nothing, since the group's id may already
  // be another's.
  const end = async (terminal: Terminal): Promise<void> => {
    if (!terminal.ended) {
      terminal.ended = true;
      killGroup(terminal.proc.pid);
      if (terminal.guard !== undefined) closeQuietly(terminal.guard);
    }
    await terminal.exited;
  };

  return {
    create,
    output: (params) => {
      const terminal = find(TERMINAL.output, params);
      if ("error" in terminal || "result" in terminal) return Promise.resolve(terminal);
      return Promise.resolve({
        result: {
          output: terminal.output.toString("utf8"),
          truncated: terminal.truncated,
          ...(terminal.exit === undefined ? {} : { exitStatus: terminal.exit }),
        },
      });
    },
    wait: async (params, cancelled) => {
      const terminal = find(TERMINAL.wait, params);
      if ("error" in terminal || "result" in terminal) return terminal;
      const withdrawn = new Promise<undefined>((resolve) => {
        if (cancelled.aborted) resolve(undefined);
        cancelled.addEventListener("abort", () => resolve(undefined), { once: true });
      });
      const exit = await Promise.race([terminal.exited, withdrawn]);
      return exit === undefined
        ? refusal(TERMINAL.wait, "the wait", ACP_ERRORS.request_cancelled, "cancelled")
        : { result: exit };
    },
    kill: async (params) => {
      const terminal = find(TERMINAL.kill, params);
      if ("error" in terminal || "result" in terminal) return terminal;
      await end(terminal);
      return { result: {} };
    },
    release: async (params) => {
      const terminal = find(TERMINAL.release, params);
      if ("error" in terminal || "result" in terminal) return terminal;
      await end(terminal);
      terminals.delete(asText(params["terminalId"]) ?? "");
      return { result: {} };
    },
    close: async () => {
      await Promise.all([...terminals.values()].map(end));
      terminals.clear();
    },
  };
};
