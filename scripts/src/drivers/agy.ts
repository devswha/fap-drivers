import { interactiveTerminal } from "../driver-kit/terminal-surface.ts";
import { ownSurface } from "../driver-kit/surfaces.ts";
import type { Capabilities, Preset } from "../driver-kit/capabilities.ts";
import type {
  Driver,
  DriverKit,
  HarnessEvent,
  Host,
  Model,
  SessionRef,
  ThreadContext,
  TurnOutcome,
} from "../driver-kit/contract.ts";
import type { Frame, Step } from "../driver-kit/specs.ts";
import { childEnv } from "../core/env-secrets/env.ts";
import { asNumber, asText, isRecord } from "../core/disk/files.ts";
import { assertNever, Refusal } from "../core/primitives/result.ts";
import { parseUsage } from "../core/thread-store/turns.ts";

// Antigravity's CLI in headless print mode. `--input-format stream-json` reads the message as one
// NDJSON frame on stdin and runs one turn for it; with end of input after that frame, agy prints
// its `result` event and exits. The message therefore never reaches the argv.

const STDERR_TAIL = 2_000;

const capabilities: Capabilities = {
  steer: false,
  resume: true,
  fork: false,
  structured_output: "native",
  usage: "tokens",
  presets: ["full-access", "auto", "accept-edits", "read-only"],
  reasoning: ["low", "medium", "high", "xhigh", "max"],
  handover: "skill-dir",
  models: "listed",
  placement: "local",
};

type Agy = {
  readonly conversation?: string;
  readonly result?: Frame;
};

const permissionFlags = (preset: Preset): string[] => {
  switch (preset) {
    case "full-access":
      return ["--dangerously-skip-permissions"];
    case "auto":
      return ["--mode", "auto"];
    case "accept-edits":
      return ["--mode", "accept-edits"];
    case "read-only":
      return ["--mode", "plan"];
    default:
      return assertNever(preset);
  }
};

// A handed-over skill is a pointer to a file outside the workspace, so reading outside the
// workspace has to be allowed whenever skills are handed over.
const agyArgv = (thread: ThreadContext, ref: SessionRef | undefined): string[] => {
  const outside = thread.preset === "full-access" || thread.handover_dir !== undefined;
  const dirs = [
    ...thread.add_dirs,
    ...(thread.handover_dir === undefined ? [] : [thread.handover_dir]),
  ];
  return [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--model",
    thread.model,
    ...(ref === undefined ? [] : ["--conversation", ref.id]),
    ...permissionFlags(thread.preset),
    ...dirs.flatMap((dir) => ["--add-dir", dir]),
    ...(outside ? ["--settings", JSON.stringify({ allowNonWorkspaceAccess: true })] : []),
    ...(thread.json_schema === undefined
      ? []
      : ["--json-schema", JSON.stringify(thread.json_schema)]),
    ...(thread.reasoning === undefined ? [] : ["--effort", thread.reasoning]),
    ...thread.extra_args,
  ];
};

// agy streams an answer as deltas of a step; a tool step is reported once, when it is done.
const stepEvents = (step: Frame): HarnessEvent[] => {
  if (step["step_type"] === "agent_response") {
    const delta = asText(step["text_delta"]) ?? "";
    return delta === "" ? [] : [{ type: "text", text: delta }];
  }
  if (step["step_type"] !== "tool" || step["state"] !== "DONE") return [];
  const info = isRecord(step["tool_info"]) ? step["tool_info"] : {};
  const id = `step-${asNumber(step["step_index"]) ?? -1}`;
  const failed = info["error"] !== undefined;
  return [
    {
      type: "tool_start",
      id,
      name: asText(step["tool_name"]) ?? "tool",
      input: info["parameters"],
    },
    {
      type: "tool_end",
      id,
      output: JSON.stringify(failed ? info["error"] : (info["output"] ?? "")),
      failed,
    },
  ];
};

const reduce = (state: Agy, frame: Frame): Step<Agy> => {
  const named = asText(frame["conversation_id"]) ?? state.conversation;
  const seen: Agy = named === undefined ? state : { ...state, conversation: named };
  const step = frame["step_update"];
  if (frame["event"] === "step_update" && isRecord(step)) return [seen, stepEvents(step)];
  const result = frame["result"];
  if (frame["event"] !== "result" || !isRecord(result)) return [seen, []];
  const usage = parseUsage(result["usage"]);
  const conversation = asText(result["conversation_id"]) ?? seen.conversation;
  return [
    { ...(conversation === undefined ? {} : { conversation }), result },
    usage === undefined ? [] : [{ type: "usage", usage }],
  ];
};

const statusOf = (status: string | undefined): TurnOutcome["status"] => {
  if (status === "SUCCESS") return "success";
  if (status === "INTERRUPTED") return "interrupted";
  if (status === "CANCELED") return "canceled";
  return "error";
};

export const REGION_BLOCKED =
  /User location is not supported|FAILED_PRECONDITION.*location|region[^.\n]*(?:not supported|blocked|restricted|unavailable)|country[^.\n]*(?:not supported|blocked|restricted|unavailable)/i;

export const isRegionBlocked = (text: string): boolean => REGION_BLOCKED.test(text);

export const REGION_BLOCKED_HINT =
  "Upstream API access is blocked from this machine's IP location. Run from a supported region host or route egress through a supported region.";

const outcome = (
  state: Agy,
  exit_code: number | null,
  signal: string | null,
  stderr: string,
): TurnOutcome => {
  const { result } = state;
  const harness_status = asText(result?.["status"]);
  const status = statusOf(harness_status);
  const tail = stderr.trim().slice(-STDERR_TAIL);
  const fallback = tail === "" ? `agy exited with ${exit_code ?? signal} and no result` : tail;
  const error = asText(result?.["error"]) ?? (status === "error" ? fallback : undefined);
  const usage = parseUsage(result?.["usage"]);
  const duration_seconds = asNumber(result?.["duration_seconds"]);
  const structured_output = result?.["structured_output"];
  const regionBlocked = status === "error" && error !== undefined && isRegionBlocked(error);
  return {
    status,
    response: asText(result?.["response"]) ?? "",
    ...(harness_status === undefined ? {} : { harness_status }),
    ...(error === undefined ? {} : { error }),
    ...(regionBlocked ? { error_kind: "region_blocked", next_action: REGION_BLOCKED_HINT } : {}),
    ...(usage === undefined ? {} : { usage }),
    ...(duration_seconds === undefined ? {} : { duration_seconds }),
    ...(structured_output === undefined ? {} : { structured_output }),
    ...(exit_code === null ? {} : { exit_code }),
  };
};

// `agy models` prints `id<TAB>label` rows; every other line is progress text.
const parseModels = (stdout: string): Model[] =>
  stdout.split("\n").flatMap((line) => {
    const [id, label] = line.split("\t").map((part) => part.trim());
    return id === undefined || label === undefined || id === "" ? [] : [{ id, label }];
  });

export const models = async (host: Host, binary: string): Promise<readonly Model[]> => {
  const child = Bun.spawn([binary, "models"], {
    env: childEnv(host.env),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const [stdout, stderr, exit_code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const listed = parseModels(stdout);
  if (exit_code === 0 && listed.length > 0) return listed;
  const output = `${stdout}${stderr}`.trim().slice(-600);
  if (isRegionBlocked(output)) {
    throw new Refusal(
      "harness_unavailable",
      "`agy models` failed: user location is not supported for Antigravity API use.",
      {
        next_action: REGION_BLOCKED_HINT,
        details: { exit_code, region_blocked: true, output },
      },
    );
  }
  throw new Refusal("harness_unavailable", "`agy models` did not return a model list.", {
    next_action: "Run `agy models` in a terminal; sign in with an interactive `agy` if it asks.",
    details: { exit_code, output },
  });
};

export const driver = (kit: DriverKit): Driver => {
  const own = kit.printDriver<Agy>({
    id: "agy",
    contract_version: 1,
    label: "Antigravity CLI (agy)",
    capabilities,
    default_model: "gemini-4-neon-high",
    locate: (host) => host.which("agy"),
    models,
    init: () => ({}),
    reduce,
    session: (state) => (state.conversation === undefined ? undefined : { id: state.conversation }),
    ended: (state) => state.result !== undefined,
    command: (thread, turn, ref) => ({
      argv: agyArgv(thread, ref),
      env: {},
      stdin: `${JSON.stringify({ event: "user", message: { content: turn.message } })}\n`,
    }),
    outcome,
  });
  return {
    ...own,
    surfaces: [ownSurface(own, "default"), interactiveTerminal("agy", own.label)],
  };
};
