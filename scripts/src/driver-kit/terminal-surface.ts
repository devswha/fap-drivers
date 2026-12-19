import { Refusal } from "../core/primitives/result.ts";
import { childEnv } from "../core/env-secrets/env.ts";
import { existingHcSocket } from "../core/fleet/hc-socket.ts";
import { hasCode } from "../core/disk/files.ts";
import { FAP_VERSION } from "./fap-spec.ts";
import { fapDriver } from "./fap.ts";
import type { Driver, Host, Surface, Usable } from "./contract.ts";
import { kit } from "./kit.ts";

// A harness CLI run in a herdr-core terminal through the FAP terminal bridge. The thread's binary
// is the harness's own (so a caller's `bins` entry still names it); the terminal wire runs the
// bridge with the bun on PATH, as the turn runner is run.
const bridged = (argv: readonly string[], label: string, interactive = false): Driver =>
  fapDriver(
    { fap: FAP_VERSION, id: "terminal", label, wire: "terminal", command: argv },
    kit,
    interactive,
  );

export type TerminalCommand = {
  /** The CLI and any flags explicitly chosen for this surface. */
  readonly argv: readonly [string, ...string[]];
  /** A flag `--help` must list, or that binary cannot run under `argv` and the surface is unusable. */
  readonly required?: { readonly flag: string; readonly reason: string };
};

const HELP_TIMEOUT_MS = 10_000;

const escapeRegExp = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`);

// The whole option as help lists it, alone or in a synopsis such as `[--no-daemon]`: a longer
// option it prefixes (`--no-daemon-status`, `--no-daemon.status`) does not count.
const listsOption = (help: string, flag: string): boolean =>
  new RegExp(`(^|[\\s,[(|])${escapeRegExp(flag)}(?=$|[\\s,\\])|=])`, "m").test(help);

// Undefined when the binary cannot be started at all.
const helpLists = async (
  host: Host,
  binary: string,
  flag: string,
): Promise<boolean | undefined> => {
  let child: ReturnType<typeof Bun.spawn<"ignore", "pipe", "ignore">>;
  try {
    child = Bun.spawn([binary, "--help"], {
      env: childEnv(host.env),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: HELP_TIMEOUT_MS,
    });
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "EACCES")) return undefined;
    throw error;
  }
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return code === 0 && listsOption(stdout, flag);
};

const usableWith =
  (command: TerminalCommand) =>
  async (host: Host, binary: string): Promise<Usable> => {
    if (existingHcSocket(host.env, host.home) === undefined && host.which("hc") === undefined) {
      return {
        ok: false,
        reason: "hc_not_installed",
        next_action: "Install herdr-core (hc) to run the harness in a terminal.",
      };
    }
    const { required } = command;
    if (required === undefined) return { ok: true };
    const listed = await helpLists(host, binary, required.flag);
    if (listed === undefined) {
      return { ok: false, reason: "not_runnable", next_action: `Check that ${binary} exists.` };
    }
    if (listed) return { ok: true };
    return {
      ok: false,
      reason: required.reason,
      next_action: `Update ${binary} to a version whose --help lists ${required.flag}.`,
    };
  };

/**
 * The bridge cannot answer a dialog, so the only preset offered is full-access, and the CLI
 * never starts without the flags of `command`.
 */
export const terminalSurface = (command: TerminalCommand, label: string): Surface => {
  const [program] = command.argv;
  const shape = bridged(command.argv, label);
  // The terminal wire offers only full-access and no reasoning level (fapDriver).
  const { close_thread, capabilities } = shape;
  return {
    id: "terminal",
    label: `${label} in a herdr-core terminal`,
    capabilities,
    locate: (host) => host.which(program),
    usable: usableWith(command),
    open: shape.open,
    ...(close_thread === undefined ? {} : { close_thread }),
  };
};

/**
 * Only for a person watching the terminal. A bare CLI may already have broad permissions, so
 * the host and caller must explicitly permit full access. No bypass or backend flag is added.
 */
export const interactiveTerminal = (
  program: "agy" | "claude" | "codex",
  label: string,
): Surface => {
  const shape = bridged([program], label, true);
  return {
    id: "terminal-interactive",
    label: `${label} with approvals in the terminal`,
    capabilities: { ...shape.capabilities, interactive_terminal: true, add_dirs: false },
    locate: (host) => host.which(program),
    usable: usableWith({ argv: [program] }),
    open: (thread) => {
      if (
        thread.requests !== "wait" ||
        thread.preset !== "full-access" ||
        thread.extra_args.length ||
        thread.add_dirs.length ||
        thread.adopted ||
        thread.config !== undefined
      ) {
        throw new Refusal(
          "unsupported",
          "This terminal needs native settings and a person to answer prompts.",
        );
      }
      return shape.open(thread);
    },
    ...(shape.close_thread === undefined ? {} : { close_thread: shape.close_thread }),
  };
};
