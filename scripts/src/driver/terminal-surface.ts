import { bunBinary, childEnv } from "../core/env.ts";
import { hasCode } from "../core/files.ts";
import { FAP_VERSION } from "./fap-spec.ts";
import { fapDriver } from "./fap.ts";
import type { Capabilities } from "./capabilities.ts";
import type { Driver, Host, Surface, Usable } from "./contract.ts";
import { kit } from "./kit.ts";

// A harness CLI run in a herdr-core terminal through the FAP terminal bridge. The thread's binary
// is the harness's own (so a caller's `bins` entry still names it); the bridge that drives it is
// a bun script, run by the bun on PATH as the turn runner is.
const bridged = (argv: readonly string[], label: string): Driver =>
  fapDriver({ fap: FAP_VERSION, id: "terminal", label, wire: "terminal", command: argv }, kit);

export type TerminalCommand = {
  /** The CLI and the flags that keep it from ever raising a dialog or reaching a shared server. */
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
    if (host.which("hc") === undefined) {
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
  const [program, ...flags] = command.argv;
  const shape = bridged(command.argv, label);
  const { close_thread } = shape;
  // The bridge starts the CLI with fixed flags and passes it no reasoning level, so none is offered.
  const capabilities: Capabilities = {
    ...shape.capabilities,
    presets: ["full-access"],
    reasoning: [],
  };
  return {
    id: "terminal",
    label: `${label} in a herdr-core terminal`,
    capabilities,
    locate: (host) => host.which(program),
    usable: usableWith(command),
    open: (thread) =>
      bridged([thread.binary, ...flags], label).open({ ...thread, binary: bunBinary() }),
    ...(close_thread === undefined ? {} : { close_thread }),
  };
};
