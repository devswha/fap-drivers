import { stopGroup, systemProcesses, type Processes } from "../core/process/group-ending.ts";
import { childEnv, type Settings } from "../core/env-secrets/env.ts";
import { hcCliExecOutput, hcMachineExec, type HcOutput } from "../core/fleet/hc-client.ts";
import { existingHcSocket } from "../core/fleet/hc-socket.ts";
import { checkReachName } from "../core/thread-store/target.ts";
import { Refusal } from "../core/primitives/result.ts";
import { hostSetting } from "../core/primitives/host-names.ts";
import { retryHcExec } from "./hc-exec-retry.ts";

export const TRANSPORTS = ["hc", "ssh"] as const;
export type Transport = (typeof TRANSPORTS)[number];

export type Output = HcOutput;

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

// The transport this caller can run a command on another machine with: the one it names, else
// herdr-core when hc is installed, else ssh when ssh is.
const availableTransport = (settings: Settings): Transport | undefined => {
  const forced = TRANSPORTS.find(
    (name) => name === hostSetting(settings.env, "FAP_DRIVERS_TRANSPORT"),
  );
  if (forced !== undefined) return forced;
  if (existingHcSocket(settings.env, settings.home) !== undefined) return "hc";
  if (locate(settings, "hc") !== null) return "hc";
  if (locate(settings, "ssh") !== null) return "ssh";
  return undefined;
};

export const transportOf = (settings: Settings): Transport => {
  const transport = availableTransport(settings);
  if (transport !== undefined) return transport;
  throw new Refusal("unsupported", "Reaching another machine needs herdr-core (hc) or ssh.", {
    next_action: "Install one of them, or run this call on that machine itself.",
    details: { reason: "no_transport" },
  });
};

/**
 * The transport a device thread's pointer (`reach`) and its creator's origin (`via`) name: this
 * caller's, else `ssh`. They never name the route a call takes, which link/select.ts chooses per
 * caller and device, and nothing routes by them; they hold a value every skill reads, because an
 * older one takes any other `reach` for a corrupt pointer and any other `via` for a bad origin. A
 * caller with neither hc nor ssh reaches other machines over pipes alone (a provider passed to
 * connect({ pipes }), a command in links.json), and of the two ssh is the one that holds a pipe.
 */
export const recordedTransport = (settings: Settings): Transport =>
  availableTransport(settings) ?? "ssh";

const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];

const argvOf = (transport: Transport, command: RemoteCommand): string[] => {
  const { device, script, args = [], stdin, timeout_s } = command;
  switch (transport) {
    case "hc": {
      const input = stdin === undefined ? [] : ["-i"];
      const head = [
        "hc",
        "exec",
        "--on",
        device,
        "--timeout",
        String(timeout_s),
        "--json",
        ...input,
        "--",
      ];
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

export const runOn = (settings: Settings, command: RemoteCommand): Promise<Output> => {
  const transport = transportOf(settings);
  if (transport === "hc") {
    const socket = existingHcSocket(settings.env, settings.home);
    return retryHcExec(command, async (attempt) => {
      if (socket === undefined)
        return hcCliExecOutput(
          await capture(settings, argvOf("hc", attempt), attempt.stdin, attempt.signal),
        );
      return hcMachineExec(
        socket,
        {
          on: attempt.device,
          argv: ["sh", "-c", attempt.script, "sh", ...(attempt.args ?? [])],
          timeout: attempt.timeout_s,
          ...(attempt.stdin === undefined ? {} : { input: attempt.stdin }),
        },
        attempt.signal,
      );
    });
  }
  return capture(settings, argvOf(transport, command), command.stdin, command.signal);
};

/** The device name meaning this machine itself. */
export const LOCAL = "local";

/** Runs a POSIX shell script on this machine (`local`) or on a device. */
export const runScript = (settings: Settings, command: RemoteCommand): Promise<Output> =>
  command.device === LOCAL
    ? capture(settings, ["sh", "-c", command.script, "sh", ...(command.args ?? [])], command.stdin)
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
// local shell started under it, and nothing outlives the subscription. `processes` is what the
// system answers about that group (a test hands in its own).
export const streamFrom = (
  settings: Settings,
  device: string,
  line: string,
  processes: Processes = systemProcesses,
): Stream => {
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
    // A reach that exited on its own (a link that dropped, a far end that finished) may not be
    // reaped yet when its output ends; it is waited for, never signalled (stopGroup).
    stop: () => stopGroup(child, "SIGTERM", processes),
  };
};
