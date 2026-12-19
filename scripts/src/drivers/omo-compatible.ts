import { LEVELS, type Capabilities } from "../driver-kit/capabilities.ts";
import type {
  Driver,
  DriverKit,
  Host,
  SessionRef,
  ThreadContext,
  TurnOutcome,
} from "../driver-kit/contract.ts";
import { forkAtLaunch } from "../driver-kit/fork-at-launch.ts";
import { DEFAULT_SURFACE, ownSurface } from "../driver-kit/surfaces.ts";
import { answerDialog } from "../driver-kit/omo-dialogs.ts";
import { listOmoModels, omoDefaultModel } from "../driver-kit/omo-models.ts";
import {
  fields,
  isResponse,
  promptAck,
  reduce,
  refOf,
  START,
  steerAck,
  usageOf,
  type Omo,
} from "../driver-kit/omo-rpc-frames.ts";
import type { Ask, Frame, RpcSpec } from "../driver-kit/specs.ts";
import { asNumber, asText } from "../core/disk/files.ts";

// A local process speaking the RPC wire omo, senpi and pi share (`--mode rpc`): one process per
// runner, JSON frames on stdin and stdout. It writes no ready frame, so the answer to a first
// `get_state` is the ready signal, and it names the session file only in query replies, never
// in a turn's own events. The harness id `omo` is the relay driver; this one is the general mode.

const capabilities: Capabilities = {
  steer: true,
  resume: true,
  // `--fork <session>` copies the source's session into a new one when the child starts.
  fork: true,
  structured_output: "prompted",
  usage: "tokens+cost",
  // What `auto` and `accept-edits` would ask about is refused (omo-dialogs.ts).
  presets: ["full-access", "auto", "accept-edits", "read-only"],
  reasoning: [...LEVELS],
  handover: "native",
  // `--list-models` lists the catalog, but omo also takes patterns, so any name is passed on.
  models: "free",
  placement: "local",
};

const PARENT = /^You were started by omo thread `([^`]+)`/;

const SCRUB = ["PI_*", "SENPI_*", "OMO_*"];

// Any of the three serves the wire; `bins["omo-compatible"]` names another one.
const locate = (host: Host): string | undefined =>
  host.which("omo") ?? host.which("senpi") ?? host.which("pi");

// The native handover text names the parent thread first; that thread is the parent session.
const spawnedBy = (thread: ThreadContext): string[] => {
  const parent = PARENT.exec(thread.context ?? "")?.[1];
  if (parent === undefined) return [];
  const ancestry = { parentSessionId: parent, rootSessionId: parent, taskId: thread.thread };
  return ["--spawned-by", JSON.stringify(ancestry)];
};

const omoArgv = (thread: ThreadContext, ref: SessionRef | undefined): string[] => [
  "--mode",
  "rpc",
  "--model",
  thread.model,
  ...(thread.reasoning === undefined ? [] : ["--thinking", thread.reasoning]),
  "--permission-preset",
  thread.preset,
  ...(ref === undefined
    ? spawnedBy(thread)
    : [ref.fork === true ? "--fork" : "--session", ref.file ?? ref.id]),
  ...thread.extra_args,
];

const finish = async (state: Omo, ask: Ask): Promise<TurnOutcome> => {
  const query = (type: string): Promise<Frame> =>
    ask((id) => ({ send: { id, type }, match: (frame) => frame["id"] === id }));
  const [last, stats] = await Promise.all([
    query("get_last_assistant_text"),
    query("get_session_stats"),
  ]);
  const data = fields(stats["data"]);
  const usage = usageOf(data);
  const cost_usd = asNumber(data["cost"]);
  const status = state.failure !== undefined ? "error" : state.aborted ? "interrupted" : "success";
  return {
    status,
    response: state.answered ? (asText(fields(last["data"])["text"]) ?? "") : "",
    ...(state.failure === undefined ? {} : { error: state.failure }),
    ...(usage === undefined ? {} : { usage }),
    ...(cost_usd === undefined ? {} : { cost_usd }),
  };
};

const identity = {
  id: "omo-compatible",
  contract_version: 1,
  label: "omo-compatible (omo, senpi or pi in RPC mode)",
  capabilities,
  // No default_model: with none named, the child runs the machine's own omo default (prepare).
  // A child started from inside an omo session refuses to load its trust state while these
  // are set (exit 78, trust-load-mismatch); the parent is already in the handover text.
  scrub_env: SCRUB,
  locate,
  models: (host, binary) => listOmoModels(host, binary, SCRUB),
  prepare: async (params, host) => {
    if (params.model !== undefined) return { cwd_local: true };
    const binary = params.binary ?? locate(host);
    if (binary === undefined) return { cwd_local: true };
    return { cwd_local: true, model: await omoDefaultModel(host, binary, SCRUB) };
  },
} as const satisfies Omit<Driver, "open">;

// The spec is built per thread: the prompt frame names the thread, the parent pointer depends
// on whether the session exists yet, and the ready probe's session file is this child's.
const specFor = (thread: ThreadContext, known: () => SessionRef | undefined): RpcSpec<Omo> => {
  let probed: SessionRef | undefined;
  return {
    ...identity,
    command: (launch, ref) => ({ argv: omoArgv(launch, ref), env: {} }),
    ready: (id) => ({
      probe: { id, type: "get_state" },
      read: (frame) => {
        if (!isResponse(frame, "get_state", id)) return false;
        probed = refOf(fields(frame["data"]));
        return true;
      },
    }),
    init: () => START,
    reduce: (state, frame) => reduce(state, frame, probed),
    session: (state) => state.session,
    prompt: (turn, id) => ({
      send: {
        id,
        type: "prompt",
        message:
          known() === undefined && thread.context !== undefined
            ? `${thread.context}\n\n${turn.message}`
            : turn.message,
        clientMessageId: `${thread.thread}-${turn.turn_id}`,
      },
      ack: (frame) => (isResponse(frame, "prompt", id) ? promptAck(frame) : undefined),
    }),
    steer: (message) => ({
      send: {
        id: message.id,
        type: "steer",
        message: message.text,
        clientMessageId: `${thread.thread}-${message.id}`,
      },
      ack: (frame) => (isResponse(frame, "steer", message.id) ? steerAck(frame) : undefined),
    }),
    abort: () => ({ type: "abort" }),
    answer: (frame) => answerDialog(frame, thread.preset),
    settled: (_state, frame) => frame["type"] === "agent_settled",
    finish,
  };
};

const own = (kit: DriverKit): Driver => ({
  ...identity,
  open: (thread) => {
    let known = thread.session;
    const conversation = kit.rpcDriver(specFor(thread, () => known)).open(thread);
    return {
      ...conversation,
      run: (turn, io) =>
        conversation.run(turn, {
          ...io,
          session: (ref) => {
            known = ref;
            io.session(ref);
          },
        }),
    };
  },
});

// One surface, the driver's own, which forks at launch.
export const driver = (kit: DriverKit): Driver => {
  const made = own(kit);
  return { ...made, surfaces: [ownSurface(made, DEFAULT_SURFACE, forkAtLaunch("omo"))] };
};
