import { machineId, nodeId } from "./origin.ts";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { eventsFile } from "./events.ts";
import { hasCode, readJson, waitForFile } from "./files.ts";
import type { ThreadId, TurnId } from "./ids.ts";
import { assertNever, receiptFrom } from "./result.ts";
import { readSteer } from "./steers.ts";
import { threadPath } from "./store.ts";
import { turnFiles } from "./turns.ts";
import type { Settings } from "./env.ts";

// What a send answers: the receipt of a turn, or of a steer that is pending or failed.

const STEER_WAIT_MS = 10_000;
const CLI = join(import.meta.dir, "..", "..", "cli.ts");

export type Receipt = {
  readonly address: string;
  readonly thread: ThreadId;
  readonly turn_id: TurnId;
  /** `follow_up`: queued behind a running turn; `uncertain`: a steer that may have reached it. */
  readonly delivery: "new_turn" | "steer" | "follow_up" | "uncertain";
  readonly result_path: string;
  readonly events_path: string;
  /** Prints one line per event and exits when the thread is idle: hand it to a monitor. */
  readonly watch_command: string;
  /** Set on a relay thread: its harness is reached through the `omo` CLI, not as a child here. */
  readonly transport?: "cli";
};

/** A steer no runner has settled within 10 s; its receipt appears at `receipt_path`. */
export type PendingSteer = {
  readonly address: string;
  readonly thread: ThreadId;
  readonly delivery: "steer";
  readonly status: "pending";
  readonly receipt_path: string;
};

/** A steer no harness was offered: the runner that took it could not work the thread. */
export type FailedSteer = {
  readonly address: string;
  readonly thread: ThreadId;
  readonly delivery: "steer";
  readonly status: "failed";
  /**
   * Why, as a failed turn's `error` reads: the error code, then its message. Not named `error`,
   * which on a result is the body of a call that was refused.
   */
  readonly reason: string;
  /** Where a runner writes this answer as the steer's receipt. */
  readonly receipt_path: string;
};

export type Sent = Receipt | PendingSteer | FailedSteer;

const quote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** What a receipt is written from: the thread, and the device of a relay thread. */
export type Receipted = { readonly thread: ThreadId; readonly device?: string };

export const receiptOf = (
  settings: Settings,
  record: Receipted,
  turn_id: TurnId,
  delivery: Receipt["delivery"],
): Receipt => {
  const dir = threadPath(settings.stateDir, record.thread);
  return {
    address: nodeId(machineId(settings.env), record.thread),
    thread: record.thread,
    turn_id,
    delivery,
    result_path: turnFiles(dir, turn_id).result,
    events_path: eventsFile(dir),
    watch_command: `OMO_HARNESS_STATE=${quote(dirname(dirname(dir)))} bun ${quote(CLI)} watch ${record.thread} --from ${turn_id}`,
    ...(record.device === undefined ? {} : { transport: "cli" }),
  };
};

// A steer is answered from its slot, which says where the message went (or that it went nowhere,
// because the thread cannot be worked) before the runner copies that into receipt.json. A runner
// that died between the two so leaves an answer and not a steer pending for ever.
export const steerReceipt = async (
  settings: Settings,
  record: Receipted,
  slot: TurnId,
): Promise<Sent> => {
  const { thread } = record;
  const address = nodeId(machineId(settings.env), thread);
  const dir = threadPath(settings.stateDir, thread);
  const receipt_path = turnFiles(dir, slot).receipt;
  const outcome = (await readSteer(dir, slot))?.outcome;
  if (outcome === undefined)
    return { address, thread, delivery: "steer", status: "pending", receipt_path };
  switch (outcome.delivery) {
    case "failed":
      return {
        address,
        thread,
        delivery: "steer",
        status: "failed",
        reason: outcome.error,
        receipt_path,
      };
    case "steer":
    case "follow_up":
    case "uncertain":
      return receiptOf(settings, record, outcome.turn_id, outcome.delivery);
    default:
      return assertNever(outcome);
  }
};

export const replayReceipt = (settings: Settings, record: Receipted, slot: TurnId): Receipt =>
  receiptOf(settings, record, slot, "new_turn");

// Whether what a slot stands for is still to run: its own turn until that turn has a result; a
// steer until it is settled, and then the turn it was applied or promoted to, until that one has
// a result. A steer refused outright owes nothing.
export const owesWork = async (dir: string, slot: TurnId): Promise<boolean> => {
  const ended = (turn: TurnId): boolean => existsSync(turnFiles(dir, turn).result);
  if (!existsSync(turnFiles(dir, slot).steer)) return !ended(slot);
  const outcome = (await readSteer(dir, slot))?.outcome;
  if (outcome === undefined) return true;
  return "turn_id" in outcome && !ended(outcome.turn_id);
};

export const replaySend = async (
  settings: Settings,
  record: Receipted,
  slot: TurnId,
): Promise<Sent> => {
  const files = turnFiles(threadPath(settings.stateDir, record.thread), slot);
  const first = existsSync(files.steer)
    ? await steerReceipt(settings, record, slot)
    : receiptOf(settings, record, slot, await slotDelivery(files.request, slot));
  return receiptFrom(undefined, undefined, { first });
};

const slotDelivery = async (path: string, slot: TurnId): Promise<Receipt["delivery"]> => {
  const delivery = (await readJson(path))?.["delivery"];
  if (delivery === "follow_up" || delivery === "new_turn") return delivery;
  // Old queued requests recorded no admission state. A later slot alone does not prove
  // whether the previous turn was busy when the message was submitted.
  return slot === "t0001" ? "new_turn" : "uncertain";
};

export type SteerClock = {
  readonly now: () => number;
  readonly waitFor: (path: string, ms: number) => Promise<boolean>;
};

const SYSTEM_CLOCK: SteerClock = { now: () => Date.now(), waitFor: waitForFile };

/**
 * A steer has one deadline, taken before it is published: its receipt is waited for only for
 * what is left of it, so a slow publish never stretches it, and none is left at the deadline.
 */
export const steerDeadline = (clock: SteerClock = SYSTEM_CLOCK) => {
  const deadline = clock.now() + STEER_WAIT_MS;
  return async (receipt: string): Promise<boolean> => {
    const found = await clock.waitFor(receipt, Math.max(0, deadline - clock.now()));
    if (found && clock.now() <= deadline) return true;
    const dir = dirname(receipt);
    const state = join(dir, "steer-state.json");
    // ctime follows the publishing rename, not the earlier construction of its payload.
    const publishedByDeadline = async (path: string) => {
      try {
        return (await stat(path)).ctimeMs <= deadline;
      } catch (error) {
        if (hasCode(error, "ENOENT")) return false;
        throw error;
      }
    };
    if (await publishedByDeadline(join(dir, "request.json"))) return true;
    const ended = (await readJson(state))?.["state"];
    return (
      (ended === "applied" || ended === "unknown" || ended === "failed") &&
      (await publishedByDeadline(state))
    );
  };
};

/** A published steer's answer: its receipt once a runner settled it within its deadline, else pending. */
export const steerAnswer = async (
  settings: Settings,
  record: Receipted,
  slot: TurnId,
  settled: (receipt: string) => Promise<boolean>,
): Promise<Sent> => {
  const receipt_path = turnFiles(threadPath(settings.stateDir, record.thread), slot).receipt;
  // The deadline decides: a steer whose receipt did not come by then is pending, however soon it
  // is settled after; its receipt carries that settlement. A replay reads the slot (steerReceipt).
  if (!(await settled(receipt_path))) {
    return {
      address: nodeId(machineId(settings.env), record.thread),
      thread: record.thread,
      delivery: "steer",
      status: "pending",
      receipt_path,
    };
  }
  return steerReceipt(settings, record, slot);
};
