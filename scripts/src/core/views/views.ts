import type { Level, Preset } from "../../driver-kit/capabilities.ts";
import type { RequestsSetting } from "../../driver-kit/contract.ts";
import type { CheckReceipt } from "../checks/checks.ts";
import { eventsFile } from "../events/events.ts";
import type { Failures } from "../thread-store/failures.ts";
import type { ThreadId, TurnId } from "../primitives/ids.ts";
import type { Origin } from "../thread-store/origin.ts";
import type { SubagentLink } from "../thread-store/subagent-link.ts";
import { readSession, threadPath, type ThreadRecord } from "../thread-store/store.ts";
import {
  readTurns,
  turnFiles,
  type Turns,
  type TurnState,
  type TurnStatus,
  type Usage,
} from "../thread-store/turns.ts";

export type ThreadStatus = "running" | "idle" | "archived";

export type TurnView = {
  readonly turn_id: TurnId;
  readonly status: TurnStatus;
  /** Appears when the turn ends: watch it with a file monitor to be woken. */
  readonly result_path: string;
  /** The thread's event log, one JSON object per line, written while turns run. */
  readonly events_path: string;
  readonly summary?: string;
  readonly response?: string;
  readonly error?: string;
  readonly error_kind?: string;
  readonly next_action?: string;
  readonly structured_output?: unknown;
  readonly structured_error?: string;
  readonly usage?: Usage;
  readonly cost_usd?: number;
  readonly duration_seconds?: number;
  /** The turn's failed tool calls, once it has ended (core/thread-store/failures.ts). */
  readonly failures?: Failures;
  /** The runner's receipts for the thread's checks: observations beside the turn's status. */
  readonly checks?: readonly CheckReceipt[];
};

/** A particular agent terminal on the answering host. A reference grants no control. */
export type TerminalRef = {
  readonly provider: string;
  readonly terminal_id: string;
  readonly instance_id: string;
  readonly ownership: "owned" | "borrowed";
};

export type ThreadView = {
  readonly thread: ThreadId;
  readonly name: string;
  readonly alias?: string;
  readonly harness: string;
  /** The surface the thread runs on; absent on threads created before surfaces. */
  readonly surface?: string;
  readonly status: ThreadStatus;
  readonly cwd: string;
  readonly model: string;
  readonly reasoning?: Level;
  readonly permission_preset: Preset;
  /** Who answers the harness's requests, when not the preset at once. */
  readonly requests?: RequestsSetting;
  readonly parent_thread?: string;
  /** A subagent's link to the parent thread and turn that started it (fap#11). */
  readonly subagent?: SubagentLink;
  /** Who created the thread; absent on threads created before origins were recorded. */
  readonly origin?: Origin;
  readonly handed_skills: number;
  /** The skills the thread's first message asked the agent to activate. */
  readonly skills?: readonly string[];
  readonly default_skills?: readonly string[];
  readonly preamble?: string;
  readonly memory_dirs: readonly string[];
  readonly session_id?: string;
  /** Only on a fresh read or list while the host can verify the terminal. */
  readonly terminal_ref?: TerminalRef;
  readonly turns: number;
  readonly queued: number;
  readonly last_turn?: TurnView;
  readonly created_at: string;
  readonly updated_at: string;
};

export const turnView = (threadDir: string, state: TurnState): TurnView => {
  const { request, result } = state;
  return {
    turn_id: request.turn_id,
    status: state.status,
    result_path: turnFiles(threadDir, request.turn_id).result,
    events_path: eventsFile(threadDir),
    ...(request.summary === undefined ? {} : { summary: request.summary }),
    ...(result === undefined ? {} : { response: result.response }),
    ...(result?.error === undefined ? {} : { error: result.error }),
    ...(result?.error_kind === undefined ? {} : { error_kind: result.error_kind }),
    ...(result?.next_action === undefined ? {} : { next_action: result.next_action }),
    ...(result?.structured_output === undefined
      ? {}
      : { structured_output: result.structured_output }),
    ...(result?.structured_error === undefined
      ? {}
      : { structured_error: result.structured_error }),
    ...(result?.usage === undefined ? {} : { usage: result.usage }),
    ...(result?.cost_usd === undefined ? {} : { cost_usd: result.cost_usd }),
    ...(result?.duration_seconds === undefined
      ? {}
      : { duration_seconds: result.duration_seconds }),
    ...(result?.failures === undefined ? {} : { failures: result.failures }),
    ...(result?.checks === undefined ? {} : { checks: result.checks }),
  };
};

export const isOpen = (state: TurnState): boolean =>
  state.status === "running" || state.status === "queued";

export const statusOf = (record: ThreadRecord, turns: Turns): ThreadStatus => {
  if (record.closed_at !== undefined) return "archived";
  const busy = turns.states.some(
    (state) => state.status === "running" || (state.status === "queued" && turns.live),
  );
  return busy ? "running" : "idle";
};

export const threadView = async (stateDir: string, record: ThreadRecord): Promise<ThreadView> => {
  const dir = threadPath(stateDir, record.thread);
  const turns = await readTurns(dir);
  const session = await readSession(dir);
  const last = turns.states.at(-1);
  return {
    thread: record.thread,
    name: record.name,
    harness: record.harness,
    status: statusOf(record, turns),
    cwd: record.cwd,
    model: record.model,
    permission_preset: record.permission_preset,
    handed_skills: record.handed_skills,
    ...(record.skills === undefined ? {} : { skills: record.skills }),
    ...(record.default_skills && { default_skills: record.default_skills }),
    ...(record.preamble && { preamble: record.preamble }),
    memory_dirs: record.memory_dirs,
    turns: turns.states.length,
    queued: turns.states.filter((state) => state.status === "queued").length,
    created_at: record.created_at,
    updated_at: record.updated_at,
    ...(record.alias === undefined ? {} : { alias: record.alias }),
    ...(record.surface === undefined ? {} : { surface: record.surface }),
    ...(record.reasoning === undefined ? {} : { reasoning: record.reasoning }),
    ...(record.requests === undefined ? {} : { requests: record.requests }),
    ...(record.parent_thread === undefined ? {} : { parent_thread: record.parent_thread }),
    ...(record.subagent === undefined ? {} : { subagent: record.subagent }),
    ...(record.origin === undefined ? {} : { origin: record.origin }),
    ...(session === undefined ? {} : { session_id: session.id }),
    ...(last === undefined ? {} : { last_turn: turnView(dir, last) }),
  };
};
