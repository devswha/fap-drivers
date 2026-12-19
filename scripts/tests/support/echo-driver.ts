import { join } from "node:path";
import type { Capabilities } from "../../src/driver-kit/capabilities.ts";
import type {
  DriverKit,
  Driver,
  HarnessEvent,
  SessionRef,
  ThreadContext,
  TurnInput,
  Usage,
} from "../../src/driver-kit/contract.ts";
import type { Frame, PrintSpec, RpcSpec } from "../../src/driver-kit/specs.ts";
import { isRecord } from "../../src/core/disk/files.ts";
import { requestPolicy } from "../../src/core/requests/requests.ts";
import { APPROVAL_KINDS, decide } from "../../src/driver-kit/approvals.ts";

// The echo driver over fake-echo.ts, built only from the kit as an external driver file is.
const BINARY = join(import.meta.dir, "fake-echo.ts");

const capabilities = (steer: boolean): Capabilities => ({
  steer,
  resume: true,
  fork: false,
  structured_output: "prompted",
  usage: "tokens",
  presets: ["full-access", "auto", "accept-edits", "read-only"],
  reasoning: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  handover: "index",
  models: "free",
  placement: "local",
});

export type Echo = {
  readonly text: string;
  readonly session?: SessionRef;
  readonly usage?: Usage;
  readonly done: boolean;
  readonly aborted: boolean;
};

const START: Echo = { text: "", done: false, aborted: false };

const text = (frame: Frame, key: string): string => {
  const value = frame[key];
  return typeof value === "string" ? value : "";
};

const usageOf = (value: unknown): Usage | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const number = (key: string): number => {
    const field: unknown = Reflect.get(value, key);
    return typeof field === "number" ? field : 0;
  };
  return {
    input_tokens: number("input_tokens"),
    output_tokens: number("output_tokens"),
    thinking_tokens: number("thinking_tokens"),
    cache_read_tokens: number("cache_read_tokens"),
    total_tokens: number("total_tokens"),
  };
};

const reduce = (state: Echo, frame: Frame): readonly [Echo, readonly HarnessEvent[]] => {
  switch (frame["type"]) {
    case "sample": {
      const tag = text(frame, "tag");
      return [
        state,
        [{ type: "tool_start", id: tag, name: "sample", input: { tag, data: frame["data"] } }],
      ];
    }
    case "session":
      return [{ ...state, session: { id: text(frame, "id") } }, []];
    case "text":
      return [
        { ...state, text: state.text + text(frame, "text") },
        [{ type: "text", text: text(frame, "text") }],
      ];
    case "done": {
      const usage = usageOf(frame["usage"]);
      if (usage === undefined) return [{ ...state, done: true }, []];
      return [{ ...state, done: true, usage }, [{ type: "usage", usage }]];
    }
    case "settled":
      return [{ ...state, done: true, aborted: frame["aborted"] === true }, []];
    default:
      return [state, []];
  }
};

// Context goes in by a launch flag at every launch, as a launch-flag harness requires.
const flags = (thread: ThreadContext, ref: SessionRef | undefined): string[] => [
  "--model",
  thread.model,
  ...(thread.reasoning === undefined ? [] : ["--reasoning", thread.reasoning]),
  ...(thread.context === undefined ? [] : ["--context", thread.context]),
  ...(ref === undefined ? [] : ["--resume", ref.id]),
  ...(thread.device === undefined ? [] : ["--device", thread.device]),
  ...thread.extra_args,
];

const identity = (id: string, steer: boolean) => ({
  id,
  contract_version: 1 as const,
  label: `Echo ${id}`,
  default_model: "m1",
  capabilities: capabilities(steer),
  scrub_env: ["ECHO_SECRET_*"],
  locate: () => BINARY,
  session: (state: Echo) => state.session,
  reduce,
});

export const printSpec = (id: string): PrintSpec<Echo> => ({
  ...identity(id, false),
  init: () => START,
  ended: (state) => state.done,
  command: (thread, turn: TurnInput, ref) => ({
    argv: ["print", ...flags(thread, ref)],
    env: {},
    stdin:
      turn.content === undefined
        ? turn.message
        : JSON.stringify({ message: turn.message, content: turn.content }),
  }),
  outcome: (state, exit_code, signal, stderr) =>
    exit_code === 0 && state.done
      ? {
          status: "success",
          response: state.text,
          exit_code,
          ...(state.usage === undefined ? {} : { usage: state.usage }),
        }
      : {
          status: "error",
          response: state.text,
          error: stderr.trim() === "" ? `exit ${exit_code ?? signal}` : stderr.trim(),
          ...(exit_code === null ? {} : { exit_code }),
        },
});

export const driver = (kit: DriverKit): Driver => kit.printDriver(printSpec("echo"));

// The negative fixture of the conformance kit: it never hands the session ref back to the
// harness, so a resumed turn starts a new session.
export const driverForgetful = (kit: DriverKit): Driver => {
  const spec = printSpec("echo-forgetful");
  return kit.printDriver({ ...spec, command: (thread, turn) => spec.command(thread, turn) });
};

// The message also rides on the argv, as it does for a harness with no stdin form; only the
// declared one tells the caller so.
const onArgv = (kit: DriverKit, id: string, declared: boolean): Driver => {
  const spec = printSpec(id);
  return kit.printDriver({
    ...spec,
    capabilities: { ...spec.capabilities, ...(declared ? { message_on_argv: true } : {}) },
    command: (thread, turn, ref) => {
      const command = spec.command(thread, turn, ref);
      return { ...command, argv: [...command.argv, "--message", turn.message] };
    },
  });
};

export const driverOnArgv = (kit: DriverKit): Driver => onArgv(kit, "echo-argv", false);
export const driverOnArgvDeclared = (kit: DriverKit): Driver =>
  onArgv(kit, "echo-argv-declared", true);

export const driverRpc = (kit: DriverKit): Driver => kit.rpcDriver<Echo>(rpcSpec);

// A harness that names its session only when asked: frames never carry it, a state query does.
export const driverRpcQueried = (kit: DriverKit): Driver =>
  kit.rpcDriver<Echo>({
    ...rpcSpec,
    id: "echo-rpc-queried",
    label: "Echo echo-rpc-queried",
    session: () => undefined,
    opened: async (ask) => {
      const state = await ask((id) => ({
        send: { type: "get_state", id },
        match: (frame) => frame["type"] === "state" && frame["id"] === id,
      }));
      return { id: text(state, "session") };
    },
  });

const ASK_OPTIONS = [
  { option_id: "allow", name: "Allow", option_kind: "allow_once" },
  { option_id: "decline", name: "Decline", option_kind: "reject_once" },
];

// A harness that asks its client to approve (fake-echo's approve mode): each approval is raised as
// a request through the kit's peer, answered by the thread's preset or by a caller.
export const driverRpcAsks = (kit: DriverKit): Driver =>
  kit.rpcDriver<Echo>({
    ...rpcSpec,
    id: "echo-rpc-asks",
    label: "Echo echo-rpc-asks",
    peer: (io) => ({
      serve: (frame) => {
        const kind = APPROVAL_KINDS.find((each) => each === frame["kind"]);
        if (frame["type"] !== "approval" || kind === undefined) return undefined;
        const fallback = {
          preset: io.thread.preset,
          answer: { option_id: decide(io.thread.preset, kind) === "allow" ? "allow" : "decline" },
        };
        // A command approval that names its command is raised with the command as its subject.
        const command = typeof frame["command"] === "string" ? frame["command"] : undefined;
        const asked = io.raise({
          request_kind: "permission",
          approval_kind: kind,
          title: `${kind} approval`,
          ...(command === undefined
            ? {}
            : {
                subject: {
                  type: "command",
                  command,
                  cwd: typeof frame["cwd"] === "string" ? frame["cwd"] : "",
                },
              }),
          options: ASK_OPTIONS,
          ...requestPolicy(io.thread.requests, fallback),
        });
        return asked.then((resolved) => {
          const answer = resolved.answer;
          const chosen = isRecord(answer) ? answer["option_id"] : undefined;
          return {
            type: "approval_reply",
            id: frame["id"],
            decision: chosen === "allow" ? "allow" : "decline",
          };
        });
      },
      close: () => Promise.resolve(),
    }),
  });

export const rpcSpec: RpcSpec<Echo> = {
  ...identity("echo-rpc", true),
  command: (thread, ref) => ({ argv: ["rpc", ...flags(thread, ref)], env: {} }),
  ready: () => ({ read: (frame) => frame["type"] === "ready" }),
  init: () => START,
  prompt: (turn, id) => ({
    send: { type: "prompt", id, message: turn.message },
    ack: (frame) => (frame["type"] === "ack" && frame["id"] === id ? "active" : undefined),
  }),
  steer: (message) => ({
    send: {
      type: "steer",
      id: message.id,
      message: message.text,
      ...(message.content === undefined ? {} : { content: message.content }),
    },
    ack: (frame) => {
      if (frame["type"] !== "steer_ack" || frame["id"] !== message.id) return undefined;
      return frame["applied"] === true ? "applied" : "not_applied";
    },
  }),
  abort: (id) => ({ type: "abort", id }),
  settled: (_state, frame) => frame["type"] === "settled",
  finish: async (state, ask) => {
    const stats = await ask((id) => ({
      send: { type: "stats", id },
      match: (frame) => frame["type"] === "stats" && frame["id"] === id,
    }));
    const usage = usageOf(stats["usage"]);
    return {
      status: state.aborted ? "interrupted" : "success",
      response: state.text,
      ...(usage === undefined ? {} : { usage }),
    };
  },
};
