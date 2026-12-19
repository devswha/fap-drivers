import type { Capabilities, Preset } from "../driver-kit/capabilities.ts";
import type {
  Driver,
  DriverKit,
  HarnessEvent,
  SessionRef,
  ThreadContext,
  TurnOutcome,
  Usage,
} from "../driver-kit/contract.ts";
import type { Ask, Frame, RpcSpec, Step } from "../driver-kit/specs.ts";
import { answerOmpDialog } from "../driver-kit/omp-dialogs.ts";
import { asNumber, asText, isRecord } from "../core/disk/files.ts";
import { piExitOf } from "../driver-kit/omo-rpc-frames.ts";

// omp in its line RPC mode: one process for the runner's lifetime, the message in a `prompt`
// frame on stdin. omp names its session only in the replies of `get_state` and
// `get_session_stats`, so the driver asks `get_state` the moment its child is ready (the real
// omp answers it before any prompt) and again as a turn finishes.

const capabilities: Capabilities = {
  steer: true,
  resume: true,
  fork: false,
  structured_output: "prompted",
  usage: "tokens+cost",
  // full-access runs under omp's yolo mode; every other preset under always-ask, where omp asks
  // before each tool call and omp-dialogs.ts answers by the preset.
  presets: ["full-access", "auto", "accept-edits", "read-only"],
  reasoning: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  handover: "index",
  // `omp models` prints no machine-readable list, so any name goes to omp's own fuzzy match.
  models: "free",
  placement: "local",
};

type Omp = {
  readonly id: string;
  readonly text: string;
  readonly result?: Frame;
  readonly quiet: boolean;
  // omp answered the prompt itself (`data.agentInvoked: false`) and sends no `prompt_result`.
  readonly local: boolean;
  readonly failure?: string;
  readonly session?: SessionRef;
  // omp before 18 ends a turn with `agent_end` and sends no `prompt_result`.
  readonly ended: boolean;
  readonly stop?: string;
};

const field = (frame: Frame, key: string): Frame => {
  const value = frame[key];
  return isRecord(value) ? value : {};
};

const isReply = (frame: Frame, id: string, command: string): boolean =>
  frame["type"] === "response" && frame["id"] === id && frame["command"] === command;

const ompArgv = (thread: ThreadContext, ref: SessionRef | undefined): string[] => [
  "--mode",
  "rpc",
  ...(thread.model === "" ? [] : ["--model", thread.model]),
  ...(thread.reasoning === undefined ? [] : ["--thinking", thread.reasoning]),
  "--approval-mode",
  thread.preset === "full-access" ? "yolo" : "always-ask",
  ...thread.add_dirs.flatMap((dir) => ["--add-dir", dir]),
  // A resumed session does not keep the appendix: omp builds it from this flag at every launch.
  ...(thread.context === undefined ? [] : ["--append-system-prompt", thread.context]),
  // By file, since an id prefix is looked up only in the default session folder.
  ...(ref === undefined ? [] : ["--resume", ref.file ?? ref.id]),
  ...thread.extra_args,
];

const streamEvents = (update: Frame): HarnessEvent[] => {
  const delta = asText(update["delta"]) ?? "";
  if (delta === "") return [];
  if (update["type"] === "text_delta") return [{ type: "text", text: delta }];
  if (update["type"] === "thinking_delta") return [{ type: "thinking", text: delta }];
  return [];
};

const toolStart = (frame: Frame): HarnessEvent => ({
  type: "tool_start",
  id: asText(frame["toolCallId"]) ?? "tool",
  name: asText(frame["toolName"]) ?? "tool",
  input: frame["args"],
});

const toolEnd = (frame: Frame): HarnessEvent => {
  const result = frame["result"];
  return {
    type: "tool_end",
    id: asText(frame["toolCallId"]) ?? "tool",
    output: typeof result === "string" ? result : JSON.stringify(result ?? ""),
    failed: frame["isError"] === true,
    ...(frame["isError"] === true ? piExitOf(result) : {}),
  };
};

const sessionOf = (data: Frame): SessionRef | undefined => {
  const id = asText(data["sessionId"]);
  if (id === undefined) return undefined;
  const file = asText(data["sessionFile"]);
  return file === undefined ? { id } : { id, file };
};

const reply = (state: Omp, frame: Frame): Omp => {
  const data = field(frame, "data");
  if (isReply(frame, state.id, "prompt") && data["agentInvoked"] === false) {
    return { ...state, local: true };
  }
  if (frame["command"] !== "get_state" && frame["command"] !== "get_session_stats") return state;
  const session = sessionOf(data);
  return session === undefined ? state : { ...state, session };
};

const messageEnd = (state: Omp, message: Frame): Omp => {
  if (message["role"] !== "assistant" || message["stopReason"] !== "error") return state;
  return { ...state, failure: asText(message["errorMessage"]) ?? "omp stopped with an error" };
};

const agentEnd = (state: Omp, frame: Frame): Omp => {
  const messages = Array.isArray(frame["messages"]) ? frame["messages"].filter(isRecord) : [];
  const last = messages.findLast((message) => message["role"] === "assistant");
  const stop = last === undefined ? undefined : asText(last["stopReason"]);
  return {
    ...(last === undefined ? state : messageEnd(state, last)),
    ended: true,
    ...(stop === undefined ? {} : { stop }),
  };
};

export const reduce = (state: Omp, frame: Frame): Step<Omp> => {
  switch (frame["type"]) {
    case "message_update": {
      const events = streamEvents(field(frame, "assistantMessageEvent"));
      const text = events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join("");
      return [{ ...state, text: state.text + text }, events];
    }
    case "message_end":
      return [messageEnd(state, field(frame, "message")), []];
    case "tool_execution_start":
      return [state, [toolStart(frame)]];
    case "tool_execution_end":
      return [state, [toolEnd(frame)]];
    case "prompt_result":
      return [frame["id"] === state.id ? { ...state, result: frame } : state, []];
    case "session_settled":
      return [state.result === undefined ? state : { ...state, quiet: true }, []];
    case "response":
      return [reply(state, frame), []];
    case "agent_end":
      return [agentEnd(state, frame), []];
    default:
      return [state, []];
  }
};

const settled = (state: Omp): boolean =>
  state.local ||
  state.ended ||
  (state.result !== undefined && (state.quiet || state.result["sessionSettled"] === true));

const query = (ask: Ask, command: string): Promise<Frame> =>
  ask((id) => ({
    send: { id, type: command },
    match: (frame) => isReply(frame, id, command),
  }));

const usageOf = (stats: Frame): Usage | undefined => {
  if (!isRecord(stats["tokens"])) return undefined;
  const tokens = stats["tokens"];
  return {
    input_tokens: asNumber(tokens["input"]) ?? 0,
    output_tokens: asNumber(tokens["output"]) ?? 0,
    thinking_tokens: asNumber(tokens["reasoning"]) ?? 0,
    cache_read_tokens: asNumber(tokens["cacheRead"]) ?? 0,
    total_tokens: asNumber(tokens["total"]) ?? 0,
  };
};

const statusOf = (state: Omp): TurnOutcome["status"] => {
  const reported = state.result?.["status"];
  if (reported === "aborted" || state.stop === "aborted") return "interrupted";
  if (reported === "error" || state.failure !== undefined) return "error";
  return "success";
};

// `get_state` comes first so the session ref is stored even when a later query fails.
const finish = async (state: Omp, ask: Ask): Promise<TurnOutcome> => {
  await query(ask, "get_state");
  const text = field(await query(ask, "get_last_assistant_text"), "data");
  const stats = field(await query(ask, "get_session_stats"), "data");
  const status = statusOf(state);
  const harness_status = asText(state.result?.["status"]);
  const reported = asText(field(state.result ?? {}, "error")["message"]);
  const usage = usageOf(stats);
  const cost_usd = asNumber(stats["cost"]);
  return {
    status,
    response: asText(text["text"]) ?? state.text,
    ...(harness_status === undefined ? {} : { harness_status }),
    ...(status === "error" ? { error: reported ?? state.failure ?? "omp reported an error" } : {}),
    ...(usage === undefined ? {} : { usage }),
    ...(cost_usd === undefined ? {} : { cost_usd }),
  };
};

// The spec is built per thread: the preset decides how omp's approval dialogs are answered.
const specFor = (preset: Preset): RpcSpec<Omp> => ({
  id: "omp",
  contract_version: 1,
  label: "oh-my-pi (omp)",
  capabilities,
  default_model: "anthropic/claude-opus-5-5",
  locate: (host) => host.which("omp"),
  command: (thread, ref) => ({ argv: ompArgv(thread, ref), env: {} }),
  ready: () => ({ read: (frame) => frame["type"] === "ready" }),
  opened: async (ask) => sessionOf(field(await query(ask, "get_state"), "data")),
  init: (_turn, id) => ({ id, text: "", quiet: false, local: false, ended: false }),
  prompt: (turn, id) => ({
    send: { id, type: "prompt", message: turn.message },
    ack: (frame) => {
      if (!isReply(frame, id, "prompt")) return undefined;
      return frame["success"] === true
        ? "active"
        : { rejected: asText(frame["error"]) ?? "omp refused the prompt" };
    },
  }),
  steer: (message) => ({
    send: { id: message.id, type: "steer", message: message.text },
    ack: (frame) => {
      if (!isReply(frame, message.id, "steer")) return undefined;
      return frame["success"] === true ? "applied" : "not_applied";
    },
  }),
  abort: () => ({ type: "abort" }),
  answer: (frame) => answerOmpDialog(frame, preset),
  reduce,
  session: (state) => state.session,
  settled: (state) => settled(state),
  finish,
});

export const driver = (kit: DriverKit): Driver => ({
  ...kit.rpcDriver(specFor("full-access")),
  open: (thread) => kit.rpcDriver(specFor(thread.preset)).open(thread),
});
