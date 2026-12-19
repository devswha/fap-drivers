import { existsSync } from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isStoredContent, type ContentBlock } from "../content/content.ts";
import { storedCheck, type EnvCheck } from "../env-secrets/env-check.ts";
import { asText, CorruptStateError, now, readJson, writeJson, type Json } from "../disk/files.ts";
import { isTurnId, TurnId } from "../primitives/ids.ts";
import { assertNever } from "../primitives/result.ts";
import { publishSlot, reserveSlot, type SlotOwner, takeSteer, turnFiles } from "./slots.ts";
import { storedJson } from "../redaction/publication.ts";
import { ringBell } from "./inbox-bell.ts";
import type { TurnResult } from "./turns.ts";

export type SteerRequest = {
  readonly id: string;
  readonly target: TurnId;
  readonly message: string;
  /** The blocks the steer was sent as; `message` holds their text. */
  readonly content?: readonly ContentBlock[];
  readonly created_at: string;
  /** The send's idempotency key and fingerprint, so a retry after a crash finds this steer. */
  readonly idempotency_key?: string;
  readonly idempotency_fingerprint?: string;
  /** What the sender handed over in connect({ env }), which the turn it may become runs with. */
  readonly env?: EnvCheck;
};

// No steer-state.json yet means nothing has touched the steer: it is pending. `failed` is a
// steer no harness was ever offered, because the runner that took it could not work the thread.
export const STEER_STATES = ["pending", "dispatching", "applied", "unknown", "failed"] as const;
export type SteerState = (typeof STEER_STATES)[number];

/** What the sender of a settled steer is told: where the message went, or why it went nowhere. */
export type SteerOutcome =
  | { readonly delivery: "steer" | "follow_up" | "uncertain"; readonly turn_id: TurnId }
  | { readonly delivery: "failed"; readonly error: string };

/** A state a steer ends in, with everything its receipt says beside it. */
export type Settlement =
  | { readonly state: "applied" | "unknown"; readonly turn_id: TurnId }
  | { readonly state: "failed"; readonly error: string };

export type SteerSlot = {
  readonly slot: TurnId;
  readonly request: SteerRequest;
  readonly state: SteerState;
  /** Set once the steer is settled: by its last state, or by the turn request that promoted it. */
  readonly outcome?: SteerOutcome;
};

// Only a state file written before failures carried their reason has none, and only when its
// receipt (written by an earlier runner) says nothing either is the reason generic.
const UNRECORDED = "the runner that failed this steer recorded no reason";

/**
 * Publishes a steer into its reserved slot. A runner's inbox watches turns/, not each slot
 * folder in it, so a steer written after its folder appeared would wait for the next rescan. The
 * steer is therefore written in turns/ and renamed into its slot: the one rename that publishes
 * it also changes turns/, and leaves nothing behind to clean up. The draft is no slot name, so
 * nothing ever reads it.
 */
export const publishSteer = async (
  threadDir: string,
  slot: TurnId,
  steer: Omit<SteerRequest, "id" | "created_at">,
): Promise<SteerSlot> => {
  const request: SteerRequest = { id: Bun.randomUUIDv7(), created_at: now(), ...steer };
  const draft = join(threadDir, "turns", `.steer-${slot}-${process.pid}.json`);
  await writeFile(draft, storedJson(turnFiles(threadDir, slot).steer, request));
  try {
    await rename(draft, turnFiles(threadDir, slot).steer);
  } catch (error) {
    await rm(draft, { force: true });
    throw error;
  }
  await ringBell(threadDir);
  return { slot, request, state: "pending" };
};

export const openSteer = (
  owner: SlotOwner,
  steer: Omit<SteerRequest, "id" | "created_at">,
): Promise<SteerSlot> =>
  publishSlot(owner, async (dir) => publishSteer(dir, await reserveSlot(dir), steer));

type Unsettled = Omit<SteerSlot, "outcome"> & { readonly promoted: boolean };

// A steer is settled by one write, and that write holds the whole answer: the turn request that
// makes its slot a turn, or its last state. A state names the turn itself; one written before
// states did is read with the steer's target, which is the same turn.
const outcomeOf = (
  steer: Unsettled,
  stored: Json | undefined,
  receipt: Json | undefined,
): SteerOutcome | undefined => {
  if (steer.promoted) return { delivery: "follow_up", turn_id: steer.slot };
  const named = asText(stored?.["turn_id"]);
  const turn_id = named !== undefined && isTurnId(named) ? named : steer.request.target;
  switch (steer.state) {
    case "pending":
    case "dispatching":
      return undefined;
    case "applied":
      return { delivery: "steer", turn_id };
    case "unknown":
      return { delivery: "uncertain", turn_id };
    case "failed":
      return {
        delivery: "failed",
        error: asText(stored?.["error"]) ?? asText(receipt?.["error"]) ?? UNRECORDED,
      };
    default:
      return assertNever(steer.state);
  }
};

export const readSteer = async (
  threadDir: string,
  slot: TurnId,
): Promise<SteerSlot | undefined> => {
  const files = turnFiles(threadDir, slot);
  const json = await readJson(files.steer);
  if (json === undefined) return undefined;
  const id = asText(json["id"]);
  const target = asText(json["target"]);
  const message = asText(json["message"]);
  const created_at = asText(json["created_at"]);
  if (
    id === undefined ||
    target === undefined ||
    message === undefined ||
    created_at === undefined
  ) {
    throw new CorruptStateError(files.steer, "is not a steer request");
  }
  const stored = await readJson(files.steer_state);
  const receipt = await readJson(files.receipt);
  const state = STEER_STATES.find((candidate) => candidate === stored?.["state"]) ?? "pending";
  const env = storedCheck(json["env"]);
  const content = json["content"];
  if (content !== undefined && !isStoredContent(content)) {
    throw new CorruptStateError(files.steer, "holds content that is not a list of blocks");
  }
  const request: SteerRequest = {
    id,
    target: TurnId(target),
    message,
    ...(content === undefined ? {} : { content }),
    created_at,
    ...(env === undefined ? {} : { env }),
  };
  const steer = { slot, request, state };
  const outcome = outcomeOf({ ...steer, promoted: existsSync(files.request) }, stored, receipt);
  return outcome === undefined ? steer : { ...steer, outcome };
};

export const markDispatching = (threadDir: string, slot: TurnId): Promise<void> =>
  writeJson(turnFiles(threadDir, slot).steer_state, { state: "dispatching", at: now() });

/** The result.json of a steer's slot when the steer went into another turn: no turn's result. */
type SteeredResult = {
  readonly turn_id: TurnId;
  readonly status: "steered";
  readonly steered_into: TurnId;
  readonly delivery: "steer" | "uncertain";
  readonly ended_at: string;
};

// A steer's slot is numbered like a turn, so it ends like one: with a result.json. A promoted
// steer is a turn and gets its own; any other says where the message went, or why nowhere.
const slotResult = (
  slot: TurnId,
  outcome: SteerOutcome,
): SteeredResult | TurnResult | undefined => {
  switch (outcome.delivery) {
    case "follow_up":
      return undefined;
    case "steer":
    case "uncertain":
      return {
        turn_id: slot,
        status: "steered",
        steered_into: outcome.turn_id,
        delivery: outcome.delivery,
        ended_at: now(),
      };
    case "failed":
      return {
        turn_id: slot,
        status: "error",
        response: "",
        error: outcome.error,
        ended_at: now(),
      };
    default:
      return assertNever(outcome);
  }
};

// The slot's result and the receipt are copies of what the slot already says, for whoever reads
// the turns or watches the receipt, the result first so a seen receipt has one beside it. Each is
// read back from the slot and written only when missing, so any later pass over the steers
// finishes what a runner that died right after settling one left undone, with the same answer.
export const publishSettlement = async (threadDir: string, slot: TurnId): Promise<void> => {
  const files = turnFiles(threadDir, slot);
  if (existsSync(files.receipt) && (existsSync(files.result) || existsSync(files.request))) return;
  const outcome = (await readSteer(threadDir, slot))?.outcome;
  if (outcome === undefined) return;
  const result = slotResult(slot, outcome);
  if (result !== undefined && !existsSync(files.result))
    await writeJson(files.result, result, "result");
  if (!existsSync(files.receipt)) await writeJson(files.receipt, { ...outcome, at: now() });
};

/** Ends a steer: its state first, which is the answer from then on, then its result and receipt. */
export const settleSteer = async (
  threadDir: string,
  slot: TurnId,
  settlement: Settlement,
): Promise<void> => {
  if (!(await takeSteer(threadDir, slot))) return;
  await writeJson(turnFiles(threadDir, slot).steer_state, { ...settlement, at: now() });
  await publishSettlement(threadDir, slot);
};
