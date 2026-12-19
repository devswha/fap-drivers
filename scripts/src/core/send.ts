import { requireCapability } from "../driver/capabilities.ts";
import type { Driver } from "../driver/contract.ts";
import { requireSharedEnv, threadDriver } from "./drivers.ts";
import { bunBinary, handedEnv, handedNames, harnessBinary, type Settings } from "./env.ts";
import { checkOf } from "./env-check.ts";
import { waitForFile } from "./files.ts";
import { checkHanded } from "./handed.ts";
import {
  claimKey,
  addressedCall,
  fingerprint,
  publishedSend,
  releaseKey,
  remember,
  type Call,
} from "./idempotency.ts";
import type { TurnId } from "./ids.ts";
import { ensureRunner } from "./launch.ts";
import { cached, Refusal } from "./result.ts";
import { openSteer } from "./steers.ts";
import { threadPath, type ThreadRecord } from "./store.ts";
import { locate, requireOpen } from "./target.ts";
import { openTurn, readTurns, turnFiles, type NewTurn } from "./turns.ts";
import { statusOf } from "./views.ts";
import {
  owesWork,
  receiptOf,
  replaySend,
  steerReceipt,
  type Receipt,
  type Sent,
} from "./send-receipts.ts";

export type { FailedSteer, PendingSteer, Receipt, Receipted, Sent } from "./send-receipts.ts";

const MAX_MESSAGE_BYTES = 32_768;
const STEER_WAIT_MS = 10_000;

export type SendParams = {
  readonly thread: string;
  readonly message: string;
  readonly delivery?: "auto" | "steer" | "follow_up";
  /** The running turn the caller means; queues nothing when another turn (or none) runs. */
  readonly expected_turn_id?: string;
  readonly summary?: string;
  readonly idempotency_key?: string;
  readonly all_scope?: boolean;
};

export const checkMessage = (message: string): string => {
  if (message.trim() === "") {
    throw new Refusal("invalid_arguments", "message must be a non-empty string.");
  }
  const bytes = Buffer.byteLength(message);
  if (bytes <= MAX_MESSAGE_BYTES) return message;
  throw new Refusal("message_too_large", `The message is ${bytes} bytes; the limit is 32768.`, {
    next_action: "Write the long part to a file and name the file in the message.",
  });
};

// The binaries are resolved before the turn is queued, so a machine without the harness refuses
// the message instead of keeping a turn nothing will run.
export const deliver = async (
  settings: Settings,
  record: ThreadRecord,
  driver: Driver,
  turn: NewTurn,
): Promise<Receipt> => {
  harnessBinary(settings, driver, record.binary);
  bunBinary();
  await requireSharedEnv(settings, record);
  const dir = threadPath(settings.stateDir, record.thread);
  const busy = statusOf(record, await readTurns(dir)) === "running";
  const delivery = turn.delivery ?? (busy ? "follow_up" : "new_turn");
  const check = checkOf(handedEnv(settings));
  const request = await openTurn(dir, {
    ...turn,
    delivery,
    ...(check === undefined ? {} : { env: check }),
  });
  await ensureRunner(settings, dir, request.turn_id);
  return receiptOf(settings, record, request.turn_id, delivery);
};

const steer = async (
  settings: Settings,
  record: ThreadRecord,
  target: TurnId,
  message: string,
  call: Call | undefined,
): Promise<{ readonly slot: TurnId; readonly sent: Sent }> => {
  const dir = threadPath(settings.stateDir, record.thread);
  const keyed =
    call === undefined
      ? {}
      : { idempotency_key: call.key, idempotency_fingerprint: fingerprint(call) };
  const check = checkOf(handedEnv(settings));
  const env = check === undefined ? {} : { env: check };
  const { slot } = await openSteer(dir, { target, message, ...keyed, ...env });
  // The runner seen working the target may have made its last queue scan before the steer
  // existed; a runner started now promotes it, and one still working loses this claim.
  await ensureRunner(settings, dir, slot);
  await waitForFile(turnFiles(dir, slot).receipt, STEER_WAIT_MS);
  return { slot, sent: await steerReceipt(settings, record, slot) };
};

const runningTurn = async (settings: Settings, record: ThreadRecord) =>
  (await readTurns(threadPath(settings.stateDir, record.thread))).states.find(
    (state) => state.status === "running",
  )?.request.turn_id;

export const sendMessage = async (settings: Settings, params: SendParams): Promise<Sent> => {
  const message = checkMessage(params.message);
  const delivery = params.delivery ?? "auto";
  const call = addressedCall("thread_send", params);
  const claim =
    call === undefined
      ? undefined
      : await claimKey(settings.stateDir, call, () => publishedSend(settings.stateDir, call));
  try {
    const original = claim?.kind === "made" ? claim.made : undefined;
    const { record: owner } = await locate(
      settings,
      original?.thread ?? params.thread,
      params.all_scope,
    );
    const record = original ? owner : requireOpen(owner);
    await requireSharedEnv(settings, record);
    if (original?.turn_id !== undefined && call !== undefined) {
      // Checked before an earlier receipt is answered: it stands for values its runner has.
      if (handedNames(settings).length > 0)
        await checkHanded(settings, owner, await threadDriver(owner));
      const dir = threadPath(settings.stateDir, owner.thread);
      const repair = claim?.kind === "made" && claim.recovered;
      // A receipt an earlier call got stands for work something still does: what its slot owes
      // gets a runner again (one that already lives keeps the lock and this start is a no-op).
      if (
        owner.closed_at === undefined &&
        owner.closing_at === undefined &&
        (await owesWork(dir, original.turn_id))
      )
        await ensureRunner(settings, dir, original.turn_id, true);
      const first = await replaySend(settings, owner, original.turn_id);
      return repair ? cached(first, () => remember(settings.stateDir, call, original)) : first;
    }
    const driver = await threadDriver(record);
    // Checked before anything is published. A turn published after this check is the runner's
    // to refuse (core/runner.ts), and its receipt says where.
    await checkHanded(settings, record, driver);
    if (delivery === "steer") requireCapability(driver, { kind: "feature", feature: "steer" });
    return await place(settings, { params, message, delivery, record, driver, call });
  } catch (error) {
    // A refused call made nothing, so the key goes back for a retry to use.
    if (call !== undefined && claim?.kind === "mine") await releaseKey(settings.stateDir, call);
    throw error;
  }
};

type Placing = {
  readonly params: SendParams;
  readonly message: string;
  readonly delivery: NonNullable<SendParams["delivery"]>;
  readonly record: ThreadRecord;
  readonly driver: Driver;
  readonly call: Call | undefined;
};

const place = async (settings: Settings, placing: Placing): Promise<Sent> => {
  const { params, message, delivery, record, driver, call } = placing;
  const running = await runningTurn(settings, record);
  const expected = params.expected_turn_id;
  if (expected !== undefined && running !== expected) {
    throw new Refusal("expected_turn_mismatch", `Turn ${expected} is not the running turn.`, {
      next_action: "Read the thread and send again against the turn that runs now.",
      details: { expected_turn_id: expected, current_turn_id: running ?? null },
    });
  }
  // A steer that finds no running turn has missed its turn and follows it, as a steer whose turn
  // ends before the harness took it does.
  const queue = async (): Promise<{ readonly slot: TurnId; readonly sent: Sent }> => {
    const receipt = await deliver(settings, record, driver, {
      message,
      model: record.model,
      ...(delivery === "steer" ? { delivery: "follow_up" } : {}),
      ...(params.summary === undefined ? {} : { summary: params.summary }),
      ...(call === undefined
        ? {}
        : { idempotency_key: call.key, idempotency_fingerprint: fingerprint(call) }),
    });
    return { slot: receipt.turn_id, sent: receipt };
  };
  const placed =
    delivery === "steer" && running !== undefined
      ? await steer(settings, record, running, message, call)
      : await queue();
  if (call !== undefined) {
    return cached(placed.sent, () =>
      remember(settings.stateDir, call, { thread: record.thread, turn_id: placed.slot }),
    );
  }
  return placed.sent;
};
