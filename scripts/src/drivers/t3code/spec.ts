import { join } from "node:path";
import type {
  HarnessEvent,
  Recorded,
  ThreadContext,
  TurnOutcome,
} from "../../driver-kit/contract.ts";
import type { Frame, Recovered, RpcSpec } from "../../driver-kit/specs.ts";
import { parseFrame } from "../../driver-kit/frames.ts";
import { bunBinary } from "../../core/env-secrets/env.ts";
import { asNumber, asText, isRecord } from "../../core/disk/files.ts";
import { MODE_OF } from "./catalog.ts";
import { FOLDED, foldItem, itemOf, type Folded } from "./fold.ts";
import { questionPeer } from "./peer.ts";
import { t3Capabilities } from "./capabilities.ts";

// One spec per thread for the bridge (bridge.ts): the runner's child is only that bridge, the turn
// runs in the T3 Code server, and a turn whose runner died is found again from the bridge's own
// answer naming its run, then followed on the server to its end.

export const BRIDGE = join(import.meta.dir, "bridge.ts");

export type T3Turn = {
  readonly request: string;
  readonly thread_id: string;
  readonly run_id?: string;
  readonly link?: string;
  readonly fold: Folded;
  readonly end?: string;
  readonly output?: unknown;
  readonly has_output: boolean;
  readonly error?: string;
  readonly approval?: true;
};

const resultOf = (frame: Frame): Frame | undefined =>
  frame["method"] === undefined && isRecord(frame["result"]) ? frame["result"] : undefined;

const errorText = (frame: Frame): string | undefined => {
  const error = frame["error"];
  if (!isRecord(error)) return undefined;
  return asText(error["message"]) ?? JSON.stringify(error);
};

const started = (state: T3Turn, result: Frame): T3Turn => {
  const thread_id = asText(result["threadId"]);
  const run_id = asText(result["runId"]);
  const link = asText(result["link"]);
  if (thread_id === undefined || run_id === undefined) return state;
  return { ...state, thread_id, run_id, ...(link === undefined ? {} : { link }) };
};

const settled = (state: T3Turn, params: Frame): T3Turn => {
  const failure = isRecord(params["error"])
    ? asText(params["error"]["message"])
    : asText(params["error"]);
  const link = asText(params["link"]) ?? state.link;
  return {
    ...state,
    end: asText(params["status"]) ?? "failed",
    has_output: params["output"] !== undefined,
    ...(params["output"] === undefined ? {} : { output: params["output"] }),
    ...(failure === undefined ? {} : { error: failure }),
    ...(link === undefined ? {} : { link }),
  };
};

export const reduce = (state: T3Turn, frame: Frame): readonly [T3Turn, readonly HarnessEvent[]] => {
  if (frame["id"] === state.request) {
    const result = resultOf(frame);
    return [result === undefined ? state : started(state, result), []];
  }
  const params = isRecord(frame["params"]) ? frame["params"] : {};
  if (params["runId"] === undefined || params["runId"] !== state.run_id) return [state, []];
  switch (frame["method"]) {
    case "t3/item": {
      const item = itemOf(params["item"]);
      if (item === undefined) return [state, []];
      const [fold, events] = foldItem(state.fold, item);
      return [{ ...state, fold }, events];
    }
    case "t3/settled":
      return [settled(state, params), []];
    case "t3/approval": {
      const link = asText(params["link"]) ?? state.link;
      return [
        { ...state, end: "waiting", approval: true, ...(link === undefined ? {} : { link }) },
        [],
      ];
    }
    default:
      return [state, []];
  }
};

export const outcome = (state: T3Turn, structured: boolean): TurnOutcome => {
  const response = state.fold.messages.at(-1) ?? "";
  const base = { response, ...(state.end === undefined ? {} : { harness_status: state.end }) };
  const where = state.link === undefined ? "" : ` (${state.link})`;
  if (state.approval === true) {
    return {
      ...base,
      status: "error",
      error_kind: "t3_approval_required",
      error: `The T3 Code thread waits for a permission approval, which cannot be given over MCP: approve or deny it in T3 Code${where}, then send again.`,
    };
  }
  switch (state.end) {
    case "completed":
      if (!structured) return { ...base, status: "success" };
      return state.has_output
        ? { ...base, status: "success", structured_output: state.output }
        : { ...base, status: "error", error: `T3 Code returned no output for the schema${where}` };
    case "interrupted":
    case "cancelled":
      return { ...base, status: "interrupted" };
    case undefined:
    default:
      return {
        ...base,
        status: "error",
        error: `${state.error ?? state.fold.errors.at(-1) ?? `T3 Code ended the run ${state.end ?? "unsettled"}`}${where}`,
      };
  }
};

/** The run the bridge said it started, from the turn's record: the only proof of which run is ours. */
export const claimedRun = (recorded: Recorded): Frame | undefined => {
  for (const line of recorded.lines) {
    const frame = parseFrame(line);
    const result = frame === undefined ? undefined : resultOf(frame);
    if (
      result !== undefined &&
      asText(result["runId"]) !== undefined &&
      asNumber(result["floor"]) !== undefined
    )
      return result;
  }
  return undefined;
};

const initial = (request: string, thread_id: string): T3Turn => ({
  request,
  thread_id,
  fold: FOLDED,
  has_output: false,
});

export const t3Spec = (
  thread: ThreadContext,
  identity: Pick<RpcSpec<T3Turn>, "id" | "label" | "locate">,
): RpcSpec<T3Turn> => {
  const structured = thread.json_schema !== undefined;
  return {
    ...identity,
    contract_version: 1,
    capabilities: t3Capabilities,
    live_reconfigure: true,
    command: () => ({ program: bunBinary(), argv: [BRIDGE, thread.binary], env: {} }),
    ready: (id) => ({
      probe: { id, method: "initialize", params: {} },
      read: (frame) =>
        frame["id"] !== id ? false : (errorText(frame) ?? resultOf(frame) !== undefined),
    }),
    init: (_turn, id, ref) => initial(id, ref?.id ?? ""),
    prompt: (turn, id, ref) => ({
      send: {
        id,
        method: "turn/start",
        params: {
          thread: thread.thread,
          turn: turn.turn_id,
          title: `fap-drivers ${thread.thread}`,
          cwd: thread.cwd,
          ...(ref === undefined ? {} : { threadId: ref.id }),
          model: turn.model,
          ...(turn.reasoning === undefined ? {} : { reasoning: turn.reasoning }),
          runtimeMode: MODE_OF[thread.preset],
          message: turn.message,
          ...(structured ? { outputSchema: thread.json_schema } : {}),
        },
      },
      ack: (frame) => {
        if (frame["id"] !== id) return undefined;
        const error = errorText(frame);
        return error === undefined ? "active" : { rejected: error };
      },
    }),
    steer: (message, state) =>
      state.run_id === undefined || state.end !== undefined
        ? undefined
        : {
            send: {
              id: message.id,
              method: "turn/steer",
              params: {
                thread: thread.thread,
                steer: message.id,
                threadId: state.thread_id,
                runId: state.run_id,
                message: message.text,
              },
            },
            ack: (frame) => {
              if (frame["id"] !== message.id) return undefined;
              return resultOf(frame)?.["applied"] === true ? "applied" : "not_applied";
            },
          },
    abort: (_id, _ref, state) =>
      state.run_id === undefined
        ? undefined
        : {
            id: Bun.randomUUIDv7(),
            method: "turn/interrupt",
            params: { thread: thread.thread, threadId: state.thread_id, runId: state.run_id },
          },
    peer: questionPeer,
    reduce,
    session: (state) => (state.thread_id === "" ? undefined : { id: state.thread_id }),
    settled: (state) => state.end !== undefined,
    stopped: (state) => state.end === "interrupted" || state.end === "cancelled",
    lastError: (state) => state.error ?? state.fold.errors.at(-1),
    finish: (state) => Promise.resolve(outcome(state, structured)),
    recover: async (_turn, recorded, ask): Promise<Recovered<T3Turn>> => {
      const run = claimedRun(recorded);
      const threadId = asText(run?.["threadId"]);
      const runId = asText(run?.["runId"]);
      if (run === undefined || threadId === undefined || runId === undefined) return undefined;
      const request = Bun.randomUUIDv7();
      const reply = await ask((id) => ({
        send: {
          id,
          method: "turn/follow",
          params: { threadId, runId, floor: run["floor"], structured },
        },
        match: (frame) => frame["id"] === id,
      }));
      if (errorText(reply) !== undefined) return undefined;
      return { kind: "running", state: started(initial(request, threadId), run) };
    },
  };
};
