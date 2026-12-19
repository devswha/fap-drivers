import type { Capabilities, Preset } from "../driver-kit/capabilities.ts";
import type {
  Driver,
  DriverKit,
  HarnessEvent,
  SessionRef,
  ThreadContext,
  TurnInput,
  TurnOutcome,
  Usage,
} from "../driver-kit/contract.ts";
import type { Frame, Step } from "../driver-kit/specs.ts";
import { asNumber, asText, isRecord } from "../core/disk/files.ts";
import { assertNever } from "../core/primitives/result.ts";
import { interactiveTerminal, terminalSurface } from "../driver-kit/terminal-surface.ts";
import { sdkSurface } from "./claude-sdk/surface.ts";
import { forkAtLaunch } from "../driver-kit/fork-at-launch.ts";
import { ownSurface } from "../driver-kit/surfaces.ts";
import { childEvents, childOf, rowEvent, taskRow } from "./claude-sdk/subagents.ts";

// Claude Code in print mode. `-p` reads the message from stdin, so it never reaches the argv, and
// `--output-format stream-json --verbose` prints one JSON record per line: hook lines, then
// `system/init`, the assistant and user messages, and a closing `result` record before it exits.

const STDERR_TAIL = 2_000;

const capabilities: Capabilities = {
  steer: false,
  resume: true,
  // `--resume <source> --fork-session` copies the source's conversation into a new session.
  fork: true,
  structured_output: "native",
  usage: "tokens+cost",
  // `claude --help` lists `auto` among the `--permission-mode` choices.
  presets: ["full-access", "auto", "accept-edits", "read-only"],
  reasoning: ["low", "medium", "high", "xhigh", "max"],
  handover: "index",
  models: "free",
  placement: "local",
};

export type Claude = {
  readonly model: string;
  readonly session?: string;
  /** The `error` code of an assistant record and the text it carried. */
  readonly failure?: string;
  readonly result?: Frame;
};

const permissionFlags = (preset: Preset): string[] => {
  switch (preset) {
    case "full-access":
      return ["--dangerously-skip-permissions"];
    case "auto":
      return ["--permission-mode", "auto"];
    case "accept-edits":
      return ["--permission-mode", "acceptEdits"];
    // Plan mode is a workflow, not a sandbox: it runs a writing Bash call without asking (sisyphuslabs/omo-harness-skill#36). In
    // the default mode a call Claude Code cannot prove read-only asks, and print mode denies it.
    case "read-only":
      return ["--permission-mode", "default"];
    default:
      return assertNever(preset);
  }
};

// A resumed session does not carry the appendix of the launch that created it, so the context
// rule goes on every launch.
const claudeArgv = (thread: ThreadContext, ref: SessionRef | undefined): string[] => [
  "-p",
  "--output-format",
  "stream-json",
  "--verbose",
  "--forward-subagent-text",
  "--model",
  thread.model,
  ...(thread.reasoning === undefined ? [] : ["--effort", thread.reasoning]),
  ...(ref === undefined ? [] : ["--resume", ref.id]),
  ...(ref?.fork === true ? ["--fork-session"] : []),
  ...permissionFlags(thread.preset),
  ...thread.add_dirs.flatMap((dir) => ["--add-dir", dir]),
  ...(thread.context === undefined ? [] : ["--append-system-prompt", thread.context]),
  ...(thread.json_schema === undefined
    ? []
    : ["--json-schema", JSON.stringify(thread.json_schema)]),
  ...thread.extra_args,
];

const blocksOf = (frame: Frame): readonly unknown[] => {
  const message = frame["message"];
  const content = isRecord(message) ? message["content"] : undefined;
  return Array.isArray(content) ? content : [];
};

const assistantEvent = (block: unknown): HarnessEvent[] => {
  if (!isRecord(block)) return [];
  const text = asText(block["text"]) ?? "";
  const thinking = asText(block["thinking"]) ?? "";
  switch (block["type"]) {
    case "text":
      return text === "" ? [] : [{ type: "text", text }];
    case "thinking":
      return thinking === "" ? [] : [{ type: "thinking", text: thinking }];
    case "tool_use":
      return [
        {
          type: "tool_start",
          id: asText(block["id"]) ?? "tool",
          name: asText(block["name"]) ?? "tool",
          input: block["input"],
        },
      ];
    default:
      return [];
  }
};

// Claude Code 2.1 names a failed command's exit code on a line of its own: last, after the
// command's output, on its Bash path, and first, before stderr and stdout, when the shell threw.
const EXIT_LINE = /^(?:Error: )?Exit code (\d+)$/;
const exitOf = (content: unknown): { readonly exit_code?: number } => {
  const first = Array.isArray(content) && isRecord(content[0]) ? content[0]["text"] : content;
  if (typeof first !== "string") return {};
  const lines = first.trim().split("\n");
  const code = (EXIT_LINE.exec(lines.at(-1) ?? "") ?? EXIT_LINE.exec(lines[0] ?? ""))?.[1];
  return code === undefined ? {} : { exit_code: Number(code) };
};

// A tool's answer comes back as a user message holding a `tool_result` block.
const toolEnd = (block: unknown): HarnessEvent[] => {
  if (!isRecord(block) || block["type"] !== "tool_result") return [];
  const content = block["content"];
  const failed = block["is_error"] === true;
  return [
    {
      type: "tool_end",
      id: asText(block["tool_use_id"]) ?? "tool",
      output: typeof content === "string" ? content : JSON.stringify(content ?? ""),
      failed,
      ...(failed ? exitOf(content) : {}),
    },
  ];
};

const textOf = (frame: Frame): string =>
  blocksOf(frame)
    .flatMap((block) => (isRecord(block) ? (asText(block["text"]) ?? []) : []))
    .join("");

const usageOf = (value: unknown): Usage | undefined => {
  if (!isRecord(value)) return undefined;
  const details = value["output_tokens_details"];
  const input_tokens = asNumber(value["input_tokens"]) ?? 0;
  const output_tokens = asNumber(value["output_tokens"]) ?? 0;
  const cache_read_tokens = asNumber(value["cache_read_input_tokens"]) ?? 0;
  const cache_write_tokens = asNumber(value["cache_creation_input_tokens"]);
  return {
    input_tokens,
    output_tokens,
    thinking_tokens: (isRecord(details) ? asNumber(details["thinking_tokens"]) : undefined) ?? 0,
    cache_read_tokens,
    ...(cache_write_tokens === undefined ? {} : { cache_write_tokens }),
    total_tokens: input_tokens + output_tokens + cache_read_tokens,
  };
};

const resultStep = (state: Claude, frame: Frame): Step<Claude> => {
  const usage = usageOf(frame["usage"]);
  const cost_usd = asNumber(frame["total_cost_usd"]);
  const session = asText(frame["session_id"]) ?? state.session;
  return [
    { ...state, ...(session === undefined ? {} : { session }), result: frame },
    usage === undefined
      ? []
      : [{ type: "usage", usage, ...(cost_usd === undefined ? {} : { cost_usd }) }],
  ];
};

// Records that name no session or answer (hook lines, other system records) change nothing.
export const reduce = (state: Claude, frame: Frame): Step<Claude> => {
  // A subagent's frames are the child's events: none of them is the parent turn's answer.
  const child = childOf(frame);
  if (child !== undefined) return [state, childEvents(frame, child)];
  const row = taskRow(frame);
  if (row !== undefined) return [state, [rowEvent(row)]];
  switch (frame["type"]) {
    case "system": {
      if (frame["subtype"] !== "init") return [state, []];
      const session = asText(frame["session_id"]) ?? state.session;
      const model = asText(frame["model"]);
      const seen = session === undefined ? state : { ...state, session };
      // An alias such as `opus` resolves to a full model id; the notice names the one that runs.
      return [
        seen,
        model === undefined || model === state.model
          ? []
          : [{ type: "notice", text: `claude runs model ${model}` }],
      ];
    }
    case "assistant": {
      const code = asText(frame["error"]);
      const failure = code === undefined ? state.failure : `${code}: ${textOf(frame)}`;
      return [
        failure === undefined ? state : { ...state, failure },
        blocksOf(frame).flatMap(assistantEvent),
      ];
    }
    case "user":
      return [state, blocksOf(frame).flatMap(toolEnd)];
    case "result":
      return resultStep(state, frame);
    default:
      return [state, []];
  }
};

export const outcome = (
  state: Claude,
  exit_code: number | null,
  signal: string | null,
  stderr: string,
): TurnOutcome => {
  const { result, failure } = state;
  const response = asText(result?.["result"]) ?? "";
  const failed = failure !== undefined || result === undefined || result["is_error"] === true;
  const tail = stderr.trim().slice(-STDERR_TAIL);
  const missing = tail === "" ? `claude exited with ${exit_code ?? signal} and no result` : tail;
  const error = failed ? (failure ?? (result === undefined ? missing : response)) : undefined;
  const harness_status = asText(result?.["subtype"]);
  const usage = usageOf(result?.["usage"]);
  const cost_usd = asNumber(result?.["total_cost_usd"]);
  const duration_ms = asNumber(result?.["duration_ms"]);
  const structured_output = result?.["structured_output"];
  return {
    status: failed ? "error" : "success",
    response,
    ...(harness_status === undefined ? {} : { harness_status }),
    ...(error === undefined ? {} : { error }),
    ...(usage === undefined ? {} : { usage }),
    ...(cost_usd === undefined ? {} : { cost_usd }),
    ...(duration_ms === undefined ? {} : { duration_seconds: duration_ms / 1000 }),
    ...(structured_output === undefined ? {} : { structured_output }),
    ...(exit_code === null ? {} : { exit_code }),
  };
};

const print = (kit: DriverKit): Driver =>
  kit.printDriver<Claude>({
    id: "claude",
    contract_version: 1,
    label: "Claude Code",
    capabilities,
    default_model: "opus",
    locate: (host) => host.which("claude"),
    init: (turn: TurnInput) => ({ model: turn.model }),
    reduce,
    session: (state) => (state.session === undefined ? undefined : { id: state.session }),
    ended: (state) => state.result !== undefined,
    command: (thread, turn, ref) => ({
      argv: claudeArgv(thread, ref),
      env: {},
      stdin: turn.message,
    }),
    outcome,
  });

// The Agent SDK first, then today's print mode, then the same CLI in a terminal, where only
// full-access runs.
export const driver = (kit: DriverKit): Driver => {
  const own = print(kit);
  return {
    ...own,
    surfaces: [
      sdkSurface(),
      ownSurface(own, "print", forkAtLaunch("Claude")),
      terminalSurface({ argv: ["claude", "--dangerously-skip-permissions"] }, own.label),
      interactiveTerminal("claude", own.label),
    ],
  };
};
