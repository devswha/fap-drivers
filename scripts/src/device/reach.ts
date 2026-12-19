import { childEnv, type Settings } from "../core/env.ts";
import { hasCode } from "../core/files.ts";
import { checkReachName } from "../core/target.ts";
import { Refusal } from "../core/result.ts";

export const TRANSPORTS = ["hc", "ssh"] as const;
export type Transport = (typeof TRANSPORTS)[number];

export type Output = {
  readonly exit_code: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type RemoteCommand = {
  readonly device: string;
  /** A POSIX shell script; `args` arrive as its positional parameters. */
  readonly script: string;
  readonly args?: readonly string[];
  readonly stdin?: string;
  readonly timeout_s: number;
  /** Ends the local end of the reach; the command on the device ends at its own timeout. */
  readonly signal?: AbortSignal;
};

/** A shell line running on a device for as long as it prints. */
export type Stream = {
  readonly lines: AsyncIterable<string>;
  readonly exited: Promise<Output>;
  /** Ends the local end of the reach (and with it the remote line); safe to call twice. */
  readonly stop: () => Promise<void>;
};

const STREAM_TIMEOUT_S = 86_400;

export const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

// Another machine is the one thing a harness and plain files cannot reach. herdr-core carries
// the command when it is installed; plain ssh carries it when it is not.
const locate = (settings: Settings, program: string): string | null => {
  const PATH = settings.env["PATH"];
  return PATH === undefined ? Bun.which(program) : Bun.which(program, { PATH });
};

export const transportOf = (settings: Settings): Transport => {
  const forced = TRANSPORTS.find((name) => name === settings.env["OMO_HARNESS_TRANSPORT"]);
  if (forced !== undefined) return forced;
  if (locate(settings, "hc") !== null) return "hc";
  if (locate(settings, "ssh") !== null) return "ssh";
  throw new Refusal("unsupported", "Reaching another machine needs herdr-core (hc) or ssh.", {
    next_action: "Install one of them, or run this call on that machine itself.",
    details: { reason: "no_transport" },
  });
};

const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];

const argvOf = (transport: Transport, command: RemoteCommand): string[] => {
  const { device, script, args = [], stdin, timeout_s } = command;
  switch (transport) {
    case "hc": {
      const input = stdin === undefined ? [] : ["-i"];
      const head = ["hc", "exec", "--on", device, "--timeout", String(timeout_s), ...input, "--"];
      return [...head, "sh", "-c", script, "sh", ...args];
    }
    case "ssh": {
      const line = ["sh", "-c", quote(script), "sh", ...args.map(quote)].join(" ");
      return ["ssh", ...SSH_OPTIONS, device, line];
    }
    default:
      return transport;
  }
};

const resolveProgram = (settings: Settings, argv: readonly string[]): string[] => {
  const [program = "", ...rest] = argv;
  const found = locate(settings, program);
  if (found !== null) return [found, ...rest];
  throw new Refusal("unsupported", `${program} is not on PATH.`, {
    details: { reason: "program_missing", program },
  });
};

export const capture = async (
  settings: Settings,
  argv: readonly string[],
  stdin?: string,
  signal?: AbortSignal,
): Promise<Output> => {
  const child = Bun.spawn(resolveProgram(settings, argv), {
    env: childEnv(settings.env),
    ...(signal === undefined ? {} : { signal }),
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit_code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exit_code, stdout, stderr };
};

export const runOn = (settings: Settings, command: RemoteCommand): Promise<Output> =>
  capture(settings, argvOf(transportOf(settings), command), command.stdin, command.signal);

/** The device name meaning this machine itself. */
export const LOCAL = "local";

/** Runs a POSIX shell script on this machine (`local`) or on a device. */
export const runScript = (
  settings: Settings,
  command: Omit<RemoteCommand, "stdin">,
): Promise<Output> =>
  command.device === LOCAL
    ? capture(settings, ["sh", "-c", command.script, "sh", ...(command.args ?? [])])
    : runOn(settings, { ...command, device: checkReachName(command.device) });

const streamArgv = (settings: Settings, name: string, line: string): string[] => {
  const device = checkReachName(name);
  const transport = transportOf(settings);
  switch (transport) {
    case "hc":
      return [
        "hc",
        "run",
        "--on",
        device,
        "--rm",
        "--no-notify",
        "--timeout",
        `${STREAM_TIMEOUT_S}`,
        line,
      ];
    case "ssh":
      return ["ssh", "-o", "BatchMode=yes", device, line];
    default:
      return transport;
  }
};

/** The command line that runs a shell line on a device for as long as it prints. */
export const streamOn = (settings: Settings, device: string, line: string): string =>
  streamArgv(settings, device, line)
    .map((arg) => (/^[\w./=:-]+$/.test(arg) ? arg : quote(arg)))
    .join(" ");

async function* splitLines(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of chunks) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    rest = lines.pop() ?? "";
    yield* lines;
  }
  if (rest !== "") yield rest;
}

// The reach leads its own process group, so stopping it also ends whatever the stand-in or a
// local shell started under it, and nothing outlives the subscription.
export const streamFrom = (settings: Settings, device: string, line: string): Stream => {
  const child = Bun.spawn(resolveProgram(settings, streamArgv(settings, device, line)), {
    env: childEnv(settings.env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const stderr = new Response(child.stderr).text();
  const lines = splitLines(child.stdout);
  let stdout = "";
  async function* recorded(): AsyncGenerator<string> {
    for await (const text of lines) {
      stdout += `${text}\n`;
      yield text;
    }
  }
  const exited = child.exited.then(async (exit_code) => ({
    exit_code,
    stdout,
    stderr: await stderr,
  }));
  return {
    lines: recorded(),
    exited,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch (error) {
          if (!hasCode(error, "ESRCH")) throw error;
        }
      }
      await child.exited;
    },
  };
};
