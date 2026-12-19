import { defaults, providerArgs, type CodexDefaults } from "./local.ts";
import { join } from "node:path";
import type { Capabilities } from "../../driver-kit/capabilities.ts";
import type { Recorded, ThreadContext } from "../../driver-kit/contract.ts";
import {
  StartRefused,
  type Ask,
  type Frame,
  type Recovered,
  type RpcSpec,
} from "../../driver-kit/specs.ts";
import { asText, isRecord } from "../../core/disk/files.ts";
import { bunBinary } from "../../core/env-secrets/env.ts";
import { parseFrame } from "../../driver-kit/frames.ts";
import { reduce, turnState, type CodexTurn } from "./frames.ts";
import { listedTurn, outcome } from "./outcome.ts";
import { attachesVideo, codexInput } from "./input.ts";
import type { Naming } from "./title.ts";
import { videoToolListed } from "./video-tool.ts";
import {
  answerFor,
  ownArgsProblem,
  initialize,
  INITIALIZED,
  isReplyTo,
  openThread,
  replyError,
  request,
  resultOf,
  turnInterrupt,
  turnStart,
  turnSteer,
} from "./wire.ts";

// One spec for both app-server surfaces: the frames are the same, only the child differs.
// `own` runs `codex app-server` on stdio; `attach` runs the bundled bridge to a running server.

export type Wire = { readonly kind: "own" } | { readonly kind: "attach"; readonly socket: string };

export const BRIDGE = join(import.meta.dir, "..", "..", "bridges", "codex-ws.ts");

export const appCapabilities: Capabilities = {
  steer: true,
  resume: true,
  fork: true,
  structured_output: "native",
  strict_schema: true,
  usage: "tokens",
  presets: ["full-access", "auto", "accept-edits", "read-only"],
  reasoning: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  handover: "index",
  // Names go to the server unchecked, so no create starts a process only to list them.
  models: "free",
  placement: "local",
  // Audio and images go inline as data URLs (input.ts); exec takes text only.
  content: ["audio", "image"],
  account: true,
  live_reconfigure: true,
};

// The raw record holds only what the server wrote. Only the reply to our own `turn/start` says
// which turn was ours: a shared server also broadcasts other clients' turn starts, so a runner that
// died before that reply leaves a turn no one can name, and it ends `lost`.
const claimedTurn = (recorded: Recorded): string | undefined => {
  for (const line of recorded.lines) {
    const frame = parseFrame(line);
    const turn =
      frame === undefined || frame["method"] !== undefined ? undefined : resultOf(frame)["turn"];
    if (isRecord(turn)) return asText(turn["id"]);
  }
  return undefined;
};

const noVideo = (): StartRefused =>
  new StartRefused(
    "content_unsupported",
    "Video Understanding is unavailable for this account or workspace: codex lists no video_understanding.video_view tool, so the attached video cannot be watched.",
    "Sign codex in to a ChatGPT account whose workspace has OpenAI's Video Understanding app, or attach no video.",
  );

const METHOD_NOT_FOUND = -32601;

const records = (value: unknown): Frame[] => (Array.isArray(value) ? value.filter(isRecord) : []);

// 0.14x servers have no `thread/turns/list`; `thread/read` with turns answers the same there.
// The list is read page by page until the turn turns up or the pages end.
const findTurn = async (
  ask: Ask,
  thread_id: string,
  turn_id: string,
): Promise<Frame | undefined> => {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const params = { threadId: thread_id, limit: 50, ...(cursor === undefined ? {} : { cursor }) };
    const listed = await ask((id) => ({
      send: { id, method: "thread/turns/list", params },
      match: (frame) => isReplyTo(frame, id),
    }));
    const error = listed["error"];
    if (isRecord(error) && error["code"] === METHOD_NOT_FOUND) {
      const read = await request(ask, "thread/read", { threadId: thread_id, includeTurns: true });
      const turns = records(isRecord(read["thread"]) ? read["thread"]["turns"] : undefined);
      return turns.find((turn) => turn["id"] === turn_id);
    }
    if (replyError(listed) !== undefined) return undefined;
    const page = resultOf(listed);
    const found = records(page["data"]).find((turn) => turn["id"] === turn_id);
    cursor = asText(page["nextCursor"]);
    if (found !== undefined || cursor === undefined || seen.has(cursor)) return found;
    seen.add(cursor);
  }
};

// A finished turn answers from the server's record of it. A turn still running is followed only
// on an attached server, which outlived the dead runner; an own server died with it.
const recoverTurn = async (
  wire: Wire,
  structured: boolean,
  recorded: Recorded,
  ask: Ask,
  thread_id: string,
): Promise<Recovered<CodexTurn>> => {
  const turn_id = claimedTurn(recorded);
  if (turn_id === undefined) return undefined;
  const found = await findTurn(ask, thread_id, turn_id);
  if (found === undefined) return undefined;
  const state = listedTurn("recovered", thread_id, found);
  if (state.end !== undefined) return { kind: "finished", outcome: outcome(state, structured) };
  return wire.kind === "attach" ? { kind: "running", state } : undefined;
};

// Create refuses these already; a thread recorded before that check is refused at launch too.
const ownArgs = (args: readonly string[]): readonly string[] => {
  const problem = ownArgsProblem(args);
  if (problem !== undefined)
    throw new Error(`extra_args cannot go on codex app-server: ${problem}`);
  return args;
};

export const appSpec = (
  wire: Wire,
  thread: ThreadContext,
  identity: {
    readonly id: string;
    readonly label: string;
    readonly locate: RpcSpec<CodexTurn>["locate"];
  },
  naming: Pick<Naming, "name">,
  local: CodexDefaults = defaults,
): RpcSpec<CodexTurn> => {
  const structured = thread.json_schema !== undefined;
  let thread_id = thread.session?.id ?? "";
  // Asked once per child, on its first video; a steer carries a video only once it is known listed.
  let video: Promise<boolean> | undefined;
  let videoListed = false;
  return {
    ...identity,
    contract_version: 1,
    capabilities: appCapabilities,
    live_reconfigure: true,
    default_model: local.model,
    command: () =>
      wire.kind === "own"
        ? {
            argv: ["app-server", ...providerArgs(local.provider), ...ownArgs(thread.extra_args)],
            env: {},
          }
        : { program: bunBinary(), argv: [BRIDGE, wire.socket], env: {} },
    ready: (id) => ({
      probe: initialize(id),
      read: (frame) => {
        if (!isReplyTo(frame, id)) return false;
        return (
          replyError(frame) ??
          (isRecord(frame["result"]) ? true : "codex answered initialize without a result")
        );
      },
    }),
    opened: async (ask, launched, notify) => {
      const ref = launched.session;
      notify(INITIALIZED);
      const open = openThread(thread, ref, local.provider);
      const result = await request(ask, open.method, open.params);
      const opened = isRecord(result["thread"]) ? asText(result["thread"]["id"]) : undefined;
      if (opened === undefined) throw new Error(`codex answered ${open.method} without a thread`);
      thread_id = opened;
      video = undefined;
      videoListed = false;
      await naming.name(ask, opened);
      return { id: opened };
    },
    admit: async (turn, ask) => {
      if (!attachesVideo(turn)) return;
      video ??= videoToolListed(ask, thread_id);
      videoListed = await video;
      if (!videoListed) throw noVideo();
    },
    init: (_turn, id, ref) => turnState(id, ref?.id ?? thread_id),
    prompt: (turn, id, _ref, state) => ({
      send: turnStart(id, state.thread_id, turn, thread.json_schema),
      ack: (frame) => {
        if (!isReplyTo(frame, id)) return undefined;
        const error = replyError(frame);
        return error === undefined ? "active" : { rejected: error };
      },
    }),
    // A steer whose blocks codex cannot take is declined, so it becomes a turn of its own and that
    // turn is refused with the reason: no block is dropped from what the caller sent. A video goes
    // as a steer only once this child is known to list Video Understanding; else its turn asks.
    steer: (message, state) => {
      if (state.turn_id === undefined || state.end !== undefined) return undefined;
      const prompt = {
        message: message.text,
        ...(message.content === undefined ? {} : { content: message.content }),
      };
      if (!videoListed && attachesVideo(prompt)) return undefined;
      const sent = codexInput(prompt);
      if ("problem" in sent) return undefined;
      return {
        send: turnSteer(message.id, state.thread_id, state.turn_id, sent.input),
        ack: (frame) => {
          if (!isReplyTo(frame, message.id)) return undefined;
          return replyError(frame) === undefined ? "applied" : "not_applied";
        },
      };
    },
    abort: (_id, _ref, state) =>
      state.turn_id === undefined
        ? undefined
        : turnInterrupt(Bun.randomUUIDv7(), state.thread_id, state.turn_id),
    answer: answerFor(thread.preset),
    reduce,
    session: (state) => (state.thread_id === "" ? undefined : { id: state.thread_id }),
    settled: (state) => state.end !== undefined,
    lastError: (state) => state.errors.at(-1),
    stopped: (state) => state.end === "interrupted",
    finish: (state) => Promise.resolve(outcome(state, structured)),
    recover: (_turn, recorded, ask) => recoverTurn(wire, structured, recorded, ask, thread_id),
  };
};
