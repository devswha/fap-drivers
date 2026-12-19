import type { Driver, DriverKit, HarnessEvent, Usage } from "../driver-kit/contract.ts";
import type { Frame, Step } from "../driver-kit/specs.ts";
import { asText } from "../core/disk/files.ts";
import { parseUsage } from "../core/thread-store/turns.ts";
import { LEVELS } from "../driver-kit/capabilities.ts";

type State = {
  readonly session?: string;
  readonly result?: Frame;
  readonly usage?: Usage;
};

const reduce = (state: State, frame: Frame): Step<State> => {
  const session = asText(frame["session_id"]);
  const seen = session ? { ...state, session } : state;
  const id = asText(frame["call_id"]);
  switch (frame["type"]) {
    case "tool_start": {
      if (!id) return [state, []];
      const name = asText(frame["name"]) ?? "tool";
      // fx 0.0.20 only reports a target. Newer builds also include arguments.
      const input = frame["arguments"] ?? frame["target"];
      return [state, [{ type: "tool_start", id, name, input }]];
    }
    case "tool_end": {
      if (!id) return [state, []];
      const failed = frame["status"] !== "completed";
      const output = asText(frame["error"]) ?? "";
      return [state, [{ type: "tool_end", id, failed, output }]];
    }
    case "result": {
      const events: HarnessEvent[] = [];
      const text = asText(frame["final_output"]);
      if (text) events.push({ type: "text", text });
      const counts = parseUsage(frame["usage"]);
      if (!counts) return [{ ...seen, result: frame }, events];
      // FX includes cached input in input_tokens.
      const usage = { ...counts, total_tokens: counts.input_tokens + counts.output_tokens };
      events.push({ type: "usage", usage });
      return [{ ...seen, result: frame, usage }, events];
    }
    default:
      return [seen, []];
  }
};

export const driver = (kit: DriverKit): Driver =>
  kit.printDriver<State>({
    id: "fx",
    contract_version: 1,
    label: "Vercel Labs fx",
    capabilities: {
      steer: false,
      resume: true,
      fork: false,
      structured_output: "prompted",
      usage: "tokens",
      presets: ["full-access", "auto"],
      reasoning: LEVELS,
      handover: "index",
      models: "free",
      placement: "local",
    },
    default_model: "default",
    locate: (host) => host.which("fx"),
    init: () => ({}),
    reduce,
    session: (state) => (state.session === undefined ? undefined : { id: state.session }),
    ended: (state) => state.result !== undefined,
    command: (thread, turn, ref) => ({
      argv: [
        "ask",
        "--stream-events",
        `--${thread.preset}`,
        ...(thread.model === "default" ? [] : ["--model", thread.model]),
        ...(thread.reasoning === undefined ? [] : ["--effort", thread.reasoning]),
        ...(ref === undefined ? [] : ["--resume", ref.id]),
        ...thread.extra_args,
      ],
      env: {},
      stdin: turn.message,
    }),
    outcome: ({ result, usage }, exit_code, signal, stderr) => {
      const response = asText(result?.["final_output"]);
      const success =
        exit_code === 0 &&
        result?.["exit_code"] === 0 &&
        response !== undefined &&
        !result["error"];
      const detail =
        asText(result?.["error"]) ||
        stderr.trim().slice(-2000) ||
        `fx exited with ${exit_code ?? signal} without a successful result`;
      return {
        status: success ? "success" : "error",
        response: response ?? "",
        ...(success ? {} : { error: detail }),
        ...(usage === undefined ? {} : { usage }),
        ...(exit_code === null ? {} : { exit_code }),
      };
    },
  });
