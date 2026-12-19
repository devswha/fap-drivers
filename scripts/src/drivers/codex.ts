import type { Capabilities, Level, Preset } from "../driver/capabilities.ts";
import type {
  Driver,
  DriverKit,
  HarnessEvent,
  SessionRef,
  ThreadContext,
  TurnOutcome,
  Usage,
} from "../driver/contract.ts";
import type { Frame, PrintSpec, Step } from "../driver/specs.ts";
import { asNumber, asText, isRecord } from "../core/files.ts";
import { assertNever } from "../core/result.ts";
import { parseAnswer } from "./codex-app/outcome.ts";
import { appServerSurfaces } from "./codex-app/surfaces.ts";
import { terminalSurface } from "../driver/terminal-surface.ts";
import { forkAtLaunch } from "../driver/fork-at-launch.ts";
import { ownSurface } from "../driver/surfaces.ts";

// The `exec` surface: `codex exec --json`, one process per turn, kept for a machine where no app
// server can run. The message is read from stdin through the trailing `-`, so it never reaches the
// argv.

const STDERR_TAIL = 2_000;

const capabilities: Capabilities = {
  steer: false,
  resume: true,
  // `codex exec fork <source>` copies the source's conversation into a new session at launch.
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

type Codex = {
  readonly thread_id?: string;
  readonly messages: readonly string[];
  /** Codex's own error items and stream errors; they explain a turn that never completed. */
  readonly errors: readonly string[];
  readonly open_tools: readonly string[];
  readonly usage?: Usage;
  readonly completed: boolean;
  readonly failed?: string;
};

const INITIAL: Codex = { messages: [], errors: [], open_tools: [], completed: false };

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

const effortOf = (level: Level): string => (level === "off" ? "none" : level);

const codexArgv = (thread: ThreadContext, ref: SessionRef | undefined): string[] => [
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
  ...thread.extra_args,
  "-",
];

// Codex reports cached input inside input and reasoning inside output, so the total is their sum.
const usageOf = (value: unknown): Usage | undefined => {
  if (!isRecord(value)) return undefined;
  const input_tokens = asNumber(value["input_tokens"]) ?? 0;
  const output_tokens = asNumber(value["output_tokens"]) ?? 0;
  return {
    input_tokens,
    output_tokens,
    thinking_tokens: asNumber(value["reasoning_output_tokens"]) ?? 0,
    cache_read_tokens: asNumber(value["cached_input_tokens"]) ?? 0,
    total_tokens: input_tokens + output_tokens,
  };
};

const toolStart = (item: Frame, id: string): HarnessEvent => ({
  type: "tool_start",
  id,
  name: "shell",
  input: { command: asText(item["command"]) ?? "" },
});

const commandItem = (state: Codex, item: Frame, id: string, done: boolean): Step<Codex> => {
  const open = state.open_tools.includes(id);
  if (!done) {
    return open
      ? [state, []]
      : [{ ...state, open_tools: [...state.open_tools, id] }, [toolStart(item, id)]];
  }
  const exit = asNumber(item["exit_code"]);
  const end: HarnessEvent = {
    type: "tool_end",
    id,
    output: asText(item["aggregated_output"]) ?? "",
    failed: item["status"] !== "completed" || (exit !== undefined && exit !== 0),
    ...(exit === undefined ? {} : { exit_code: exit }),
  };
  const rest = state.open_tools.filter((tool) => tool !== id);
  return [{ ...state, open_tools: rest }, open ? [end] : [toolStart(item, id), end]];
};

// An error item is a warning codex keeps going after (model metadata, a shortened skill list),
// whether it comes before or after `turn.started`; only `turn.failed` ends a turn as failed.
const itemStep = (state: Codex, item: Frame, done: boolean): Step<Codex> => {
  const id = asText(item["id"]) ?? "item";
  switch (item["type"]) {
    case "command_execution":
      return commandItem(state, item, id, done);
    case "agent_message": {
      const text = asText(item["text"]) ?? "";
      if (!done || text === "") return [state, []];
      const lead = state.messages.length === 0 ? "" : "\n\n";
      return [
        { ...state, messages: [...state.messages, text] },
        [{ type: "text", text: `${lead}${text}` }],
      ];
    }
    case "reasoning": {
      const text = asText(item["text"]) ?? "";
      return done && text !== "" ? [state, [{ type: "thinking", text }]] : [state, []];
    }
    case "error": {
      const text = asText(item["message"]) ?? "";
      return done
        ? [{ ...state, errors: [...state.errors, text] }, [{ type: "notice", text }]]
        : [state, []];
    }
    default:
      return [state, []];
  }
};

const reduce = (state: Codex, frame: Frame): Step<Codex> => {
  const item = frame["item"];
  switch (frame["type"]) {
    case "thread.started": {
      const thread_id = asText(frame["thread_id"]);
      return [thread_id === undefined ? state : { ...state, thread_id }, []];
    }
    case "item.started":
      return isRecord(item) ? itemStep(state, item, false) : [state, []];
    case "item.completed":
      return isRecord(item) ? itemStep(state, item, true) : [state, []];
    case "error": {
      const text = asText(frame["message"]) ?? "";
      return [{ ...state, errors: [...state.errors, text] }, [{ type: "notice", text }]];
    }
    case "turn.completed": {
      const usage = usageOf(frame["usage"]);
      const done: Codex = { ...state, completed: true, ...(usage === undefined ? {} : { usage }) };
      return [done, usage === undefined ? [] : [{ type: "usage", usage }]];
    }
    case "turn.failed": {
      const error = isRecord(frame["error"]) ? asText(frame["error"]["message"]) : undefined;
      return [{ ...state, failed: error ?? "codex reported turn.failed without a message" }, []];
    }
    default:
      return [state, []];
  }
};

const failureText = (state: Codex, exit: string, stderr: string): string => {
  const tail = stderr.trim().slice(-STDERR_TAIL);
  const told = [...state.errors, ...(tail === "" ? [] : [tail])].join("\n");
  return told === "" ? `codex exited with ${exit} before the turn completed` : told;
};

// The answer is codex's last agent message; with a schema it is the structured output as well.
const outcomeFor =
  (structured: boolean) =>
  (state: Codex, exit_code: number | null, signal: string | null, stderr: string): TurnOutcome => {
    const response = state.messages.at(-1) ?? "";
    const base = {
      response,
      ...(state.usage === undefined ? {} : { usage: state.usage }),
      ...(exit_code === null ? {} : { exit_code }),
    };
    if (state.failed !== undefined) {
      return { ...base, status: "error", harness_status: "turn.failed", error: state.failed };
    }
    if (!state.completed) {
      const error = failureText(state, String(exit_code ?? signal), stderr);
      return { ...base, status: "error", error };
    }
    if (!structured) return { ...base, status: "success", harness_status: "turn.completed" };
    const parsed = parseAnswer(response);
    return "value" in parsed
      ? {
          ...base,
          status: "success",
          harness_status: "turn.completed",
          structured_output: parsed.value,
        }
      : { ...base, status: "error", harness_status: "turn.completed", error: parsed.error };
  };

// Codex has no flag for an appendix, so the context leads the message, and only while the
// thread has no session: a resumed session already holds it.
const specFor = (structured: boolean): PrintSpec<Codex> => ({
  id: "codex",
  contract_version: 1,
  label: "OpenAI Codex CLI (codex)",
  capabilities,
  default_model: "gpt-6-astra",
  locate: (host) => host.which("codex"),
  init: () => INITIAL,
  reduce,
  session: (state) => (state.thread_id === undefined ? undefined : { id: state.thread_id }),
  ended: (state) => state.completed || state.failed !== undefined,
  command: (thread, turn, ref) => ({
    argv: codexArgv(thread, ref),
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
const exec = (kit: DriverKit): Driver => ({
  ...kit.printDriver(specFor(false)),
  open: (thread) => kit.printDriver(specFor(thread.json_schema !== undefined)).open(thread),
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
  const own = exec(kit);
  return {
    ...own,
    surfaces: [
      ...appServerSurfaces(kit),
      ownSurface(own, "exec", forkAtLaunch("codex")),
      terminalSurface(TERMINAL, own.label),
    ],
  };
};
