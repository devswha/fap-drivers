import { existsSync } from "node:fs";
import type { Usage } from "../../driver-kit/contract.ts";
import { storedReceipts, type CheckReceipt } from "../checks/checks.ts";
import { isStoredContent, type ContentBlock } from "../content/content.ts";
import { storedCheck, type EnvCheck } from "../env-secrets/env-check.ts";
import { storedFailures, type Failures } from "./failures.ts";
import {
  asNumber,
  asText,
  CorruptStateError,
  createExclusive,
  isRecord,
  now,
  readJson,
  writeJson,
  type Json,
} from "../disk/files.ts";
import { TurnId } from "../primitives/ids.ts";
import { isLive, readLock, systemLiveness, type HeldLock, type Liveness } from "../process/lock.ts";
import { maskJson } from "../redaction/redact.ts";
import { listSlots, publishSlot, reserveSlot, type SlotOwner, turnFiles } from "./slots.ts";
import { readSteer, type SteerSlot } from "./steers.ts";

export { turnFiles } from "./slots.ts";
export type { Usage } from "../../driver-kit/contract.ts";

// `lost` is written by a new runner for a turn a dead runner claimed and could not recover.
export const FINAL = ["success", "error", "canceled", "interrupted", "lost"] as const;
export type FinalStatus = (typeof FINAL)[number];
export type TurnStatus = FinalStatus | "queued" | "running";

export type TurnRequest = {
  readonly turn_id: TurnId;
  readonly message: string;
  /** The blocks the message was sent as; `message` holds their text. */
  readonly content?: readonly ContentBlock[];
  readonly model: string;
  readonly created_at: string;
  readonly summary?: string;
  readonly idempotency_key?: string;
  readonly idempotency_fingerprint?: string;
  readonly env?: EnvCheck;
};

export type TurnResult = {
  /** Known to have been interrupted before the prompt was sent. */
  readonly undispatched?: true;
  readonly warning?: string;
  readonly turn_id: TurnId;
  readonly status: FinalStatus;
  readonly response: string;
  readonly ended_at: string;
  readonly harness_status?: string;
  readonly error?: string;
  /** What kind of failure an `error` turn was, where the host knows (`acp_version_changed`...). */
  readonly error_kind?: string;
  /** What the caller can do about an `error` turn, where the host knows. */
  readonly next_action?: string;
  readonly structured_output?: unknown;
  /** Why a prompted structured answer could not be parsed; `structured_output` is then unset. */
  readonly structured_error?: string;
  readonly usage?: Usage;
  readonly cost_usd?: number;
  readonly duration_seconds?: number;
  readonly exit_code?: number;
  /** Absent where the harness reports no tool calls (core/thread-store/failures.ts). */
  readonly failures?: Failures;
  /** What the runner observed running the thread's checks once the turn ended (checks.ts). */
  readonly checks?: readonly CheckReceipt[];
};

export type TurnState = {
  readonly request: TurnRequest;
  readonly status: TurnStatus;
  readonly result?: TurnResult;
};

export const parseUsage = (value: unknown): Usage | undefined => {
  if (!isRecord(value)) return undefined;
  const cache_write_tokens = asNumber(value["cache_write_tokens"]);
  return {
    input_tokens: asNumber(value["input_tokens"]) ?? 0,
    output_tokens: asNumber(value["output_tokens"]) ?? 0,
    thinking_tokens: asNumber(value["thinking_tokens"]) ?? 0,
    cache_read_tokens: asNumber(value["cache_read_tokens"]) ?? 0,
    ...(cache_write_tokens === undefined ? {} : { cache_write_tokens }),
    total_tokens: asNumber(value["total_tokens"]) ?? 0,
  };
};

const parseRequest = (json: Json, path: string): TurnRequest => {
  const turn = asText(json["turn_id"]);
  const message = asText(json["message"]);
  const model = asText(json["model"]);
  const created_at = asText(json["created_at"]);
  if (
    turn === undefined ||
    message === undefined ||
    model === undefined ||
    created_at === undefined
  ) {
    throw new CorruptStateError(path, "is not a turn request");
  }
  const summary = asText(json["summary"]);
  const env = storedCheck(json["env"]);
  const content = json["content"];
  if (content !== undefined && !isStoredContent(content)) {
    throw new CorruptStateError(path, "holds content that is not a list of blocks");
  }
  return {
    turn_id: TurnId(turn),
    message,
    ...(content === undefined ? {} : { content }),
    model,
    created_at,
    ...(summary === undefined ? {} : { summary }),
    ...(env === undefined ? {} : { env }),
  };
};

const parseResult = (json: Json, path: string): TurnResult => {
  const turn = asText(json["turn_id"]);
  const status = FINAL.find((candidate) => candidate === json["status"]);
  if (turn === undefined || status === undefined) {
    throw new CorruptStateError(path, "is not a turn result");
  }
  const harness_status = asText(json["harness_status"]);
  const error = asText(json["error"]);
  const error_kind = asText(json["error_kind"]);
  const next_action = asText(json["next_action"]);
  const structured_error = asText(json["structured_error"]);
  const usage = parseUsage(json["usage"]);
  const warning = asText(json["warning"]);
  const cost_usd = asNumber(json["cost_usd"]);
  const duration_seconds = asNumber(json["duration_seconds"]);
  const exit_code = asNumber(json["exit_code"]);
  const failures = storedFailures(json["failures"]);
  const checks = storedReceipts(json["checks"]);
  return {
    turn_id: TurnId(turn),
    status,
    response: asText(json["response"]) ?? "",
    ...(status === "interrupted" && json["undispatched"] === true && { undispatched: true }),
    ended_at: asText(json["ended_at"]) ?? "",
    ...(harness_status === undefined ? {} : { harness_status }),
    ...(error === undefined ? {} : { error }),
    ...(error_kind === undefined ? {} : { error_kind }),
    ...(next_action === undefined ? {} : { next_action }),
    ...(json["structured_output"] === undefined
      ? {}
      : { structured_output: json["structured_output"] }),
    ...(structured_error === undefined ? {} : { structured_error }),
    ...(usage === undefined ? {} : { usage }),
    ...(warning === undefined ? {} : { warning }),
    ...(cost_usd === undefined ? {} : { cost_usd }),
    ...(duration_seconds === undefined ? {} : { duration_seconds }),
    ...(exit_code === undefined ? {} : { exit_code }),
    ...(failures === undefined ? {} : { failures }),
    ...(checks === undefined ? {} : { checks }),
  };
};

export const readResult = async (
  threadDir: string,
  turn: TurnId,
): Promise<TurnResult | undefined> => {
  const { result: path, stopped } = turnFiles(threadDir, turn);
  const json = (await readJson(path)) ?? (await readJson(stopped));
  return json === undefined ? undefined : parseResult(json, path);
};

export type NewTurn = {
  readonly delivery?: "new_turn" | "follow_up";
  readonly message: string;
  readonly content?: readonly ContentBlock[];
  readonly model: string;
  readonly summary?: string;
  /** The send's idempotency key, published inside the request so a retry after a crash finds it. */
  readonly idempotency_key?: string;
  /** The hash of the send's arguments, so a retry under the same key with others is refused. */
  readonly idempotency_fingerprint?: string;
  /** What the sender handed over in connect({ env }), which the turn runs with or not at all. */
  readonly env?: EnvCheck;
};

export const openTurn = (owner: SlotOwner, turn: NewTurn): Promise<TurnRequest> =>
  publishSlot(owner, async (threadDir) => {
    const turn_id = await reserveSlot(threadDir);
    const request: TurnRequest = { turn_id, created_at: now(), ...turn };
    await writeJson(turnFiles(threadDir, turn_id).request, request);
    return request;
  });

// The claim says why the turn was taken: a turn claimed to be canceled is never run, so one
// whose canceler died before writing the result still reads `canceled`, not `lost`.
export const claimTurn = (
  threadDir: string,
  turn: TurnId,
  intent: "run" | "cancel" = "run",
  protectedOutput = false,
): Promise<boolean> =>
  createExclusive(turnFiles(threadDir, turn).claim, {
    pid: process.pid,
    at: now(),
    intent,
    protected_output: protectedOutput,
  });

/**
 * Moves a claimed turn to the runner that recovers it: the claim names this process from then on,
 * with what it said of the turn kept, so the requests the recovered turn raises are this runner's.
 * Only the runner holding the thread's lock recovers a turn, so no other writer races it.
 */
export const takeOverClaim = async (threadDir: string, turn: TurnId): Promise<void> => {
  const path = turnFiles(threadDir, turn).claim;
  const claim = await readJson(path);
  await writeJson(path, { ...claim, pid: process.pid, at: now() });
};

// `hide`: values the result may not hold (a runner's handed values), hidden wherever they are.
export const finishTurn = (
  threadDir: string,
  result: TurnResult,
  hide: readonly string[] = [],
): Promise<void> =>
  writeJson(turnFiles(threadDir, result.turn_id).result, maskJson(hide, result), "result");

const writeCanceled = (threadDir: string, turn: TurnId): Promise<void> =>
  finishTurn(threadDir, { turn_id: turn, status: "canceled", response: "", ended_at: now() });

export const cancelTurn = async (threadDir: string, turn: TurnId): Promise<boolean> => {
  if (!(await claimTurn(threadDir, turn, "cancel"))) return false;
  await writeCanceled(threadDir, turn);
  return true;
};

export type Turns = {
  readonly states: readonly TurnState[];
  readonly steers: readonly SteerSlot[];
  readonly lock: HeldLock | undefined;
  readonly live: boolean;
};

// A claimed turn with no result is running while its runner lives and lost when it does not,
// unless it was claimed to be canceled: then it is canceled, whoever lives.
// An unclaimed turn is queued: the next runner takes it, even after a crash or a reboot. A slot
// with only steer.json is a steer, and a slot with neither file is still being written.
export const readTurns = async (
  threadDir: string,
  liveness: Liveness = systemLiveness,
): Promise<Turns> => {
  const states: TurnState[] = [];
  const steers: SteerSlot[] = [];
  for (const turn of await listSlots(threadDir)) {
    const files = turnFiles(threadDir, turn);
    const json = await readJson(files.request);
    if (json === undefined) {
      const steer = await readSteer(threadDir, turn);
      if (steer !== undefined) steers.push(steer);
      continue;
    }
    const request = parseRequest(json, files.request);
    const result = await readResult(threadDir, turn);
    if (result !== undefined) states.push({ request, result, status: result.status });
    else if (!existsSync(files.claim)) states.push({ request, status: "queued" });
    else if (asText((await readJson(files.claim))?.["intent"]) === "cancel") {
      states.push({ request, status: "canceled" });
    } else states.push({ request, status: "running" });
  }
  const lock = await readLock(threadDir, liveness);
  const live = await isLive(lock, liveness);
  return {
    states: live
      ? states
      : states.map((state) => (state.status === "running" ? { ...state, status: "lost" } : state)),
    steers,
    lock,
    live,
  };
};

/** Writes the result of every cancellation cut off after its claim; answers which turns. */
export const finishCanceled = async (threadDir: string): Promise<TurnId[]> => {
  const cut = (await readTurns(threadDir)).states
    .filter((state) => state.status === "canceled" && state.result === undefined)
    .map((state) => state.request.turn_id);
  for (const turn of cut) await writeCanceled(threadDir, turn);
  return cut;
};
