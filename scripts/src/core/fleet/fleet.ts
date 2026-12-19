import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Level } from "../../driver-kit/capabilities.ts";
import type { Settings } from "../env-secrets/env.ts";
import { asText, CorruptStateError, hasCode, readJson } from "../disk/files.ts";
import { toolsNodes } from "./fleet-tools.ts";
import { isThreadId } from "../primitives/ids.ts";
import { loadAliases, type Alias } from "../subagents/lineage.ts";
import {
  legacyOrigin,
  machineId,
  nodeId,
  type CreatorKind,
  type Origin,
} from "../thread-store/origin.ts";
import { readRecord, readSession, threadPath, type ThreadRecord } from "../thread-store/store.ts";
import { readTurns, turnFiles, type TurnState, type TurnStatus } from "../thread-store/turns.ts";
import { statusOf, type ThreadStatus } from "../views/views.ts";
import { liveWatchers } from "../process/watchers.ts";

// A fleet row is a thread as a person watching the machines sees it: what runs it, where, since
// when and for whom. It carries timing, counts and cost, never a message or a response.

export type Freshness = "live" | "cached" | "unreachable";

/**
 * A row's status: a harness thread's own, `inactive` for a thread-tools thread its listing shows
 * resumable with nothing running, and `unknown` for one neither tools nor relay answered about.
 */
export type NodeStatus = ThreadStatus | "inactive" | "unknown";

export type FleetTurn = {
  readonly turn_id: string;
  readonly status: TurnStatus;
  readonly started_at: string;
  readonly ended_at?: string;
  readonly running_for_s?: number;
  readonly duration_s?: number;
  readonly cost_usd?: number;
  readonly summary?: string;
};

export type FleetNode = {
  /** `<machine that keeps the record>/<thread>`. */
  readonly id: string;
  /** Where the harness runs: for a relay thread the device it reaches, not the controller. */
  readonly machine: string;
  /** The machine that keeps the record and runs the controller, when it is not `machine`. */
  readonly controller?: string;
  readonly thread: string;
  readonly name: string;
  readonly alias?: string;
  readonly harness: string;
  /** Null where the row's source cannot tell (a thread kept by thread tools); never a guess. */
  readonly model: string | null;
  readonly reasoning?: Level;
  readonly cwd: string | null;
  readonly workspace: string;
  readonly status: NodeStatus;
  readonly freshness: Freshness;
  readonly created_at: string;
  readonly age_s: number;
  readonly updated_at: string;
  readonly current?: FleetTurn;
  readonly last?: FleetTurn;
  readonly turns: number | null;
  readonly queued: number | null;
  readonly cost_usd: number | null;
  readonly tokens: number | null;
  /** How many live processes follow the thread's events (core/process/watchers.ts); null where unknown. */
  readonly watched: number | null;
  readonly runner?: { readonly pid?: number; readonly live: boolean };
  readonly origin: Origin;
  /** The view of the chain: `origin`'s, with sessions resolved to the threads they ran in. */
  readonly parent?: string;
  readonly ancestors: readonly string[];
  /** True when the resolved chain is longer than the ancestors kept. */
  readonly truncated: boolean;
  readonly root: string;
  readonly children: string[];
  readonly session_id?: string;
  /** The resources the thread was created to write (thread_create `writes`). */
  readonly writes?: readonly string[];
  readonly default_skills?: readonly string[];
  readonly preamble?: string;
  readonly transport: "local" | "relay" | "reach" | "tools";
};

/** A roster that lists a machine: the reach's (herdr-core) or the account relay's. */
export type MachineSource = "roster" | "relay";

export type FleetMachine = {
  readonly machine: string;
  /** Which rosters list it, for a machine a roster read found. */
  readonly sources?: readonly MachineSource[];
  /** The host id the machine reported, when it answered with one. */
  readonly host_id?: string;
  readonly freshness: Freshness;
  readonly as_of: string;
  readonly nodes: number;
  readonly error?: string;
  readonly skill_head?: string;
};

export type FleetExternal = {
  readonly id: string;
  readonly kind: CreatorKind;
  readonly machine: string;
  readonly children: string[];
};

export type FleetSnapshot = {
  readonly as_of: string;
  readonly machines: FleetMachine[];
  readonly nodes: FleetNode[];
  readonly roots: string[];
  readonly external: FleetExternal[];
};

export type LocalOptions = {
  readonly signal?: AbortSignal;
  readonly include_archived?: boolean;
  readonly now?: () => number;
};

/** A machine's rows and what could not be read; a corrupt thread is skipped, never fatal. */
export type LocalScan = {
  readonly nodes: FleetNode[];
  readonly errors: string[];
  readonly aliases: Readonly<Record<string, Alias>>;
};

const seconds = (ms: number): number => Math.max(0, Math.floor(ms / 1000));
export const since = (at: string, now: number): number => seconds(now - Date.parse(at));

const claimedAt = async (threadDir: string, state: TurnState): Promise<string | undefined> =>
  asText((await readJson(turnFiles(threadDir, state.request.turn_id).claim))?.["at"]);

const turnOf = async (threadDir: string, state: TurnState, now: number): Promise<FleetTurn> => {
  const { request, result } = state;
  // A claim published after readTurns belongs to the next scan.
  const started_at =
    state.status === "queued"
      ? request.created_at
      : ((await claimedAt(threadDir, state)) ?? request.created_at);
  const ended_at = result?.ended_at === "" ? undefined : result?.ended_at;
  const duration_s =
    result?.duration_seconds ??
    (ended_at === undefined ? undefined : seconds(Date.parse(ended_at) - Date.parse(started_at)));
  return {
    turn_id: request.turn_id,
    status: state.status,
    started_at,
    ...(ended_at === undefined ? {} : { ended_at }),
    ...(state.status === "running" ? { running_for_s: since(started_at, now) } : {}),
    ...(duration_s === undefined ? {} : { duration_s }),
    ...(result?.cost_usd === undefined ? {} : { cost_usd: result.cost_usd }),
    ...(request.summary === undefined ? {} : { summary: request.summary }),
  };
};

const recordNode = async (
  settings: Settings,
  record: ThreadRecord,
  machine: string,
  now: number,
): Promise<FleetNode> => {
  const dir = threadPath(settings.stateDir, record.thread);
  const turns = await readTurns(dir);
  const session = await readSession(dir);
  const open =
    turns.states.find((state) => state.status === "running") ??
    turns.states.find((state) => state.status === "queued");
  const ended = turns.states.findLast((state) => state.result !== undefined);
  const origin = record.origin ?? legacyOrigin(record, machine);
  const results = turns.states.flatMap((state) =>
    state.result === undefined ? [] : [state.result],
  );
  const lock = turns.lock;
  const runsOn = record.device_name ?? record.device;
  return {
    id: nodeId(machine, record.thread),
    machine: runsOn ?? machine,
    ...(runsOn === undefined ? {} : { controller: machine }),
    thread: record.thread,
    name: record.name,
    harness: record.harness,
    model: record.model,
    cwd: record.cwd,
    workspace: record.workspace,
    status: statusOf(record, turns),
    freshness: "live",
    created_at: record.created_at,
    age_s: since(record.created_at, now),
    updated_at: record.updated_at,
    turns: turns.states.length,
    queued: turns.states.filter((state) => state.status === "queued").length,
    cost_usd: results.reduce((sum, result) => sum + (result.cost_usd ?? 0), 0),
    tokens: results.reduce((sum, result) => sum + (result.usage?.total_tokens ?? 0), 0),
    watched: await liveWatchers(dir),
    origin,
    ancestors: origin.ancestors,
    truncated: origin.truncated,
    root: origin.root,
    children: [],
    transport: runsOn === undefined ? "local" : "relay",
    ...(record.alias === undefined ? {} : { alias: record.alias }),
    ...(record.reasoning === undefined ? {} : { reasoning: record.reasoning }),
    ...(open === undefined ? {} : { current: await turnOf(dir, open, now) }),
    ...(ended === undefined ? {} : { last: await turnOf(dir, ended, now) }),
    ...(lock === undefined
      ? {}
      : { runner: { live: turns.live, ...(lock.pid === undefined ? {} : { pid: lock.pid }) } }),
    ...(origin.parent === undefined ? {} : { parent: origin.parent }),
    ...(session === undefined ? {} : { session_id: session.id }),
    ...(record.writes === undefined ? {} : { writes: record.writes }),
    ...(record.default_skills && { default_skills: record.default_skills }),
    ...(record.preamble && { preamble: record.preamble }),
  };
};

// What cannot be read is named in the machine's error and left out; the rest is still read.
const reported = async <T>(errors: string[], fallback: T, read: () => Promise<T>): Promise<T> => {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof CorruptStateError)) throw error;
    errors.push(error.message);
    return fallback;
  }
};

const threadNames = async (stateDir: string): Promise<string[]> => {
  try {
    return (await readdir(join(stateDir, "threads"))).filter(isThreadId).sort();
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
};

/** Every thread of this machine's state folder (any workspace) and its thread-tools threads. */
export const scanLocal = async (
  settings: Settings,
  opts: LocalOptions = {},
): Promise<LocalScan> => {
  const now = (opts.now ?? Date.now)();
  const machine = machineId(settings.env);
  const errors: string[] = [];
  const nodes: FleetNode[] = [];
  for (const name of await threadNames(settings.stateDir)) {
    try {
      const record = await readRecord(join(settings.stateDir, "threads", name));
      if (record !== undefined) nodes.push(await recordNode(settings, record, machine, now));
    } catch (error) {
      if (!(error instanceof CorruptStateError)) throw error;
      errors.push(error.message);
    }
  }
  nodes.push(
    ...(await reported(errors, [], () => toolsNodes(settings, machine, now, opts.signal))),
  );
  const shown = nodes.filter(
    (node) => opts.include_archived === true || node.status !== "archived",
  );
  const aliases = await loadAliases(settings.stateDir, errors);
  return { nodes: shown, errors, aliases };
};

export const localNodes = async (settings: Settings, opts: LocalOptions = {}) =>
  (await scanLocal(settings, opts)).nodes;
