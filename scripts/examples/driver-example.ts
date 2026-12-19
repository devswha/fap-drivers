// A complete external driver, for the print wire of the echo stand-in
// (scripts/tests/support/fake-echo.ts): one process per turn, the message on stdin, one JSON
// object per stdout line. It imports nothing. The registry hands it the kit, and the types below
// are the part of the contract (scripts/src/driver-kit/contract.ts, specs.ts, capabilities.ts) this
// driver touches, so the file works copied anywhere on its own and its sha256 covers all its code.

type Frame = Readonly<Record<string, unknown>>;

type Usage = {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly thinking_tokens: number;
  readonly cache_read_tokens: number;
  readonly total_tokens: number;
};

type SessionRef = { readonly id: string };

type HarnessEvent =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "usage"; readonly usage: Usage };

type Level = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

type Capabilities = {
  readonly steer: boolean;
  readonly resume: boolean;
  readonly fork: boolean;
  readonly structured_output: "native" | "prompted";
  readonly usage: "tokens" | "tokens+cost" | "none";
  readonly presets: readonly ("full-access" | "auto" | "accept-edits" | "read-only")[];
  readonly reasoning: readonly Level[];
  readonly handover: "native" | "skill-dir" | "index";
  readonly models: "listed" | "free";
  readonly placement: "local" | "relay";
};

type Thread = {
  readonly model: string;
  readonly reasoning?: Level;
  readonly context?: string;
  readonly extra_args: readonly string[];
};

type Turn = { readonly message: string };

type Outcome =
  | {
      readonly status: "success";
      readonly response: string;
      readonly exit_code: number;
      readonly usage?: Usage;
    }
  | {
      readonly status: "error";
      readonly response: string;
      readonly error: string;
      readonly exit_code?: number;
    };

type PrintSpec<State> = {
  readonly id: string;
  readonly contract_version: 1;
  readonly label: string;
  readonly capabilities: Capabilities;
  readonly default_model?: string;
  readonly scrub_env?: readonly string[];
  readonly locate: (host: {
    readonly which: (binary: string) => string | undefined;
  }) => string | undefined;
  readonly init: (turn: Turn) => State;
  readonly ended?: (state: State) => boolean;
  readonly command: (
    thread: Thread,
    turn: Turn,
    ref?: SessionRef,
  ) => {
    readonly argv: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly stdin: string | null;
  };
  readonly reduce: (state: State, frame: Frame) => readonly [State, readonly HarnessEvent[]];
  readonly session: (state: State) => SessionRef | undefined;
  readonly outcome: (
    state: State,
    exit_code: number | null,
    signal: string | null,
    stderr: string,
  ) => Outcome;
};

// What the driver keeps while it folds one turn's frames.
type Echo = {
  readonly text: string;
  readonly session?: SessionRef;
  readonly usage?: Usage;
  readonly done: boolean;
};

const capabilities: Capabilities = {
  steer: false, // a print harness takes no message while a turn runs
  resume: true, // `--resume <id>` continues the session the first turn opened
  fork: false,
  structured_output: "prompted", // no schema flag: the core asks for JSON and parses the answer
  usage: "tokens",
  presets: ["full-access", "auto", "accept-edits", "read-only"], // it never asks for approval
  reasoning: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  handover: "index", // the context rule goes in by `--context` at every launch
  models: "free", // any model name is passed through; nothing lists them
  placement: "local",
};

const textOf = (frame: Frame, key: string): string => {
  const value = frame[key];
  return typeof value === "string" ? value : "";
};

const usageOf = (value: unknown): Usage | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const count = (key: string): number => {
    const field: unknown = Reflect.get(value, key);
    return typeof field === "number" ? field : 0;
  };
  return {
    input_tokens: count("input_tokens"),
    output_tokens: count("output_tokens"),
    thinking_tokens: count("thinking_tokens"),
    cache_read_tokens: count("cache_read_tokens"),
    total_tokens: count("total_tokens"),
  };
};

const reduce = (state: Echo, frame: Frame): readonly [Echo, readonly HarnessEvent[]] => {
  switch (frame["type"]) {
    case "session":
      return [{ ...state, session: { id: textOf(frame, "id") } }, []];
    case "text": {
      const text = textOf(frame, "text");
      return [{ ...state, text: state.text + text }, [{ type: "text", text }]];
    }
    case "done": {
      const usage = usageOf(frame["usage"]);
      if (usage === undefined) return [{ ...state, done: true }, []];
      return [{ ...state, done: true, usage }, [{ type: "usage", usage }]];
    }
    default:
      return [state, []];
  }
};

const spec: PrintSpec<Echo> = {
  id: "example",
  contract_version: 1,
  label: "Example (echo print wire)",
  capabilities,
  default_model: "echo-1",
  // The harness must never see the caller's token for some other service.
  scrub_env: ["EXAMPLE_TOKEN"],
  locate: (host) => host.which("echo-harness"),
  init: () => ({ text: "", done: false }),
  ended: (state) => state.done,
  command: (thread, turn, ref) => ({
    argv: [
      "print",
      "--model",
      thread.model,
      ...(thread.reasoning === undefined ? [] : ["--reasoning", thread.reasoning]),
      ...(thread.context === undefined ? [] : ["--context", thread.context]),
      ...(ref === undefined ? [] : ["--resume", ref.id]),
      ...thread.extra_args,
    ],
    env: {},
    stdin: turn.message,
  }),
  reduce,
  session: (state) => state.session,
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
};

// The registry calls this with the kit and checks what it returns before listing it.
export const driver = <Made>(kit: {
  readonly printDriver: <State>(spec: PrintSpec<State>) => Made;
}): Made => kit.printDriver(spec);
