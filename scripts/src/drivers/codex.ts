import { codexDefaults, defaults, providerArgs, type CodexDefaults } from "./codex-app/local.ts";
import type { Capabilities, Preset } from "../driver-kit/capabilities.ts";
import type { Driver, DriverKit, SessionRef, ThreadContext } from "../driver-kit/contract.ts";
import type { PrintSpec } from "../driver-kit/specs.ts";
import { assertNever } from "../core/primitives/result.ts";
import { INITIAL, outcomeFor, reduce, type Codex } from "./codex-exec/stream.ts";
import { appServerSurfaces } from "./codex-app/surfaces.ts";
import { effortOf } from "./codex-app/wire.ts";
import { interactiveTerminal, terminalSurface } from "../driver-kit/terminal-surface.ts";
import { forkAtLaunch } from "../driver-kit/fork-at-launch.ts";
import { ownSurface } from "../driver-kit/surfaces.ts";

// The `exec` surface: `codex exec --json`, one process per turn, kept for a machine where no app
// server can run. The message is read from stdin through the trailing `-`, so it never reaches the
// argv.

const capabilities: Capabilities = {
  steer: false,
  resume: true,
  fork: true,
  structured_output: "native",
  // codex sends --output-schema to the Responses API with strict: true, as the app server does.
  strict_schema: true,
  usage: "tokens",
  // accept-edits is left out: codex would stop on an approval request no path can answer.
  presets: ["full-access", "auto", "read-only"],
  reasoning: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  handover: "index",
  models: "free",
  placement: "local",
};

// `exec resume` rejects --sandbox and --add-dir after the subcommand, so they come before it.
const sandboxFlags = (preset: Preset): string[] => {
  switch (preset) {
    case "full-access":
      return [];
    case "auto":
      return ["--sandbox", "workspace-write"];
    case "read-only":
      return ["--sandbox", "read-only"];
    case "accept-edits":
      throw new Error("the codex driver does not run the accept-edits preset");
    default:
      return assertNever(preset);
  }
};

const codexArgv = (
  local: CodexDefaults,
  thread: ThreadContext,
  ref: SessionRef | undefined,
): string[] => [
  "exec",
  ...sandboxFlags(thread.preset),
  ...thread.add_dirs.flatMap((dir) => ["--add-dir", dir]),
  ...(ref === undefined ? [] : [ref.fork === true ? "fork" : "resume", ref.id]),
  "--json",
  "--skip-git-repo-check",
  // The resume help lists this flag beside --json, so it travels the same segment on both
  // launches and the schema's shape never depends on a prompt.
  ...(thread.json_schema_path === undefined ? [] : ["--output-schema", thread.json_schema_path]),
  ...(thread.model === "" ? [] : ["-m", thread.model]),
  ...(thread.reasoning === undefined
    ? []
    : ["-c", `model_reasoning_effort="${effortOf(thread.reasoning)}"`]),
  ...(thread.preset === "full-access" ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
  ...providerArgs(local.provider),
  ...thread.extra_args,
  "-",
];

// Codex has no flag for an appendix, so the context leads the message, and only while the
// thread has no session: a resumed session already holds it.
const specFor = (structured: boolean, local: CodexDefaults): PrintSpec<Codex> => ({
  id: "codex",
  contract_version: 1,
  label: "OpenAI Codex CLI (codex)",
  capabilities,
  default_model: local.model,
  locate: (host) => host.which("codex"),
  init: () => INITIAL,
  reduce,
  session: (state) => (state.thread_id === undefined ? undefined : { id: state.thread_id }),
  ended: (state) => state.completed || state.failed !== undefined,
  command: (thread, turn, ref) => ({
    argv: codexArgv(local, thread, ref),
    env: {},
    stdin:
      ref === undefined && thread.context !== undefined
        ? `${thread.context}\n\n${turn.message}`
        : turn.message,
  }),
  outcome: outcomeFor(structured),
});

// Whether the answer is parsed as JSON depends on the thread's schema, which the spec's
// outcome cannot see, so each thread gets a spec built for it.
const exec = (kit: DriverKit, local: CodexDefaults): Driver => ({
  ...kit.printDriver(specFor(false, local)),
  open: (thread) => kit.printDriver(specFor(thread.json_schema !== undefined, local)).open(thread),
});

// The interactive codex finds a running daemon or starts one unless told not to, and a terminal
// thread must never reach a server other clients share: a codex without --no-daemon has no
// terminal surface.
const TERMINAL = {
  argv: ["codex", "--dangerously-bypass-approvals-and-sandbox", "--no-daemon"],
  required: { flag: "--no-daemon", reason: "daemon_not_excludable" },
} as const;

// The app server first (one already running, then one of the runner's own), then today's exec
// mode, then the same CLI in a terminal, where only full-access runs. The driver's own fields stay
// exec's, so a thread recorded before surfaces existed keeps running on exec.
export const driver = (kit: DriverKit): Driver => {
  const local = kit.home === undefined ? defaults : codexDefaults(kit.home);
  const own = exec(kit, local);
  const terminal = terminalSurface(TERMINAL, own.label);
  return {
    ...own,
    uses_config_home: true,
    surfaces: [
      ...appServerSurfaces(kit, undefined, local),
      ownSurface(own, "exec", forkAtLaunch("codex")),
      local === defaults
        ? terminal
        : {
            ...terminal,
            open: (thread) =>
              terminalSurface(
                {
                  ...TERMINAL,
                  argv: [
                    ...TERMINAL.argv,
                    ...providerArgs(local.provider),
                    "--model",
                    thread.model || local.model,
                  ],
                },
                own.label,
              ).open(thread),
          },
      interactiveTerminal("codex", own.label),
    ],
  };
};
