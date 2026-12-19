import type { Infer } from "../../../vendor/surface/index.ts";
import type { inputs } from "../../ops/fields.ts";
import type { Parsed } from "../../ops/parse.ts";
import { isBorrowed, requireOwner } from "../../bridges/borrowed-terminal.ts";
import { ownerAddress } from "../thread-store/target.ts";
import { readCeilings, requirePresetCeiling } from "../env-secrets/access.ts";
import { requireCapability } from "../../driver-kit/capabilities.ts";
import { requireContent, requiredPrompt, type Prompt } from "../content/content.ts";
import type { Driver } from "../../driver-kit/contract.ts";
import { threadSchema } from "../drivers/context.ts";
import { requireSharedEnv, threadDriver } from "../drivers/drivers.ts";
import {
  bunBinary,
  handedEnv,
  handedNames,
  harnessBinary,
  type Settings,
} from "../env-secrets/env.ts";
import { checkOf } from "../env-secrets/env-check.ts";
import { isSystemError } from "../disk/files.ts";
import { checkHanded } from "./handed.ts";
import { requireMcpValues } from "./mcp-send.ts";
import { heldValueNames } from "../env-secrets/mcp-servers.ts";
import {
  claimKey,
  addressedCall,
  fingerprint,
  publishedSend,
  recordedKey,
  releaseKey,
  remember,
  type Call,
} from "../receipts/idempotency.ts";
import type { TurnId } from "../primitives/ids.ts";
import { ensureRunner } from "../turn-runner/launch.ts";
import { oneReading } from "../process/process-identity.ts";
import { cached, Refusal } from "../primitives/result.ts";
import { requireSender, signed } from "../content/sender.ts";
import { openSteer, readSteer } from "../thread-store/steers.ts";
import { threadPath, type ThreadRecord } from "../thread-store/store.ts";
import { locate, requireOpen } from "../thread-store/target.ts";
import { refuseSubagentSend } from "../thread-store/subagent-link.ts";
import { targeted, withOperation } from "../receipts/operation.ts";
import { openTurn, readTurns, type NewTurn } from "../thread-store/turns.ts";
import { statusOf } from "../views/views.ts";
import { requireStrictSchema } from "../content/strict-schema.ts";
import {
  owesWork,
  receiptOf,
  replaySend,
  steerAnswer,
  steerDeadline,
  type Receipt,
  type Sent,
} from "../receipts/receipts.ts";

export {
  replayReceipt,
  replaySend,
  steerAnswer,
  steerDeadline,
  type FailedSteer,
  type PendingSteer,
  type Receipt,
  type Receipted,
  type Sent,
} from "../receipts/receipts.ts";
export type { SteerClock } from "../env-secrets/env.ts";

/** thread_send's input as its parser hands it over (`ops/fields.ts`). */
export type SendParams = Parsed<Infer<typeof inputs.thread_send>>;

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
  const request = await openTurn(
    { stateDir: settings.stateDir, thread: record.thread },
    {
      ...turn,
      delivery,
      ...(check === undefined ? {} : { env: check }),
    },
  );
  await ensureRunner(settings, dir, request.turn_id, false, isBorrowed(record));
  return receiptOf(settings, record, request.turn_id, delivery);
};

const steer = async (
  settings: Settings,
  record: ThreadRecord,
  target: TurnId,
  prompt: Prompt,
  call: Call | undefined,
): Promise<{ readonly slot: TurnId; readonly sent: Sent }> => {
  const dir = threadPath(settings.stateDir, record.thread);
  const keyed =
    call === undefined
      ? {}
      : { idempotency_key: call.key, idempotency_fingerprint: fingerprint(call) };
  const settled = steerDeadline(settings.steerClock);
  const check = checkOf(handedEnv(settings));
  const env = check === undefined ? {} : { env: check };
  const { slot } = await openSteer(
    { stateDir: settings.stateDir, thread: record.thread },
    { target, ...prompt, ...keyed, ...env },
  );
  // The runner seen working the target may have made its last queue scan before the steer
  // existed; a runner started now promotes it, and one still working loses this claim. A steer a
  // runner already settled needs none: starting one then would only write after its end.
  if ((await readSteer(dir, slot))?.outcome === undefined) await ensureRunner(settings, dir, slot);
  return { slot, sent: await steerAnswer(settings, record, slot, settled) };
};

const runningTurn = async (settings: Settings, record: ThreadRecord) =>
  (await readTurns(threadPath(settings.stateDir, record.thread))).states.find(
    (state) => state.status === "running",
  )?.request.turn_id;

// A send is one operation (operation.ts) over its key and its thread, from its claim to its last
// write. A key already used names the thread it was used on: its index entry, else the turn a
// sender that died before indexing published under it. That thread is admitted by its id, whatever
// the address names by now (a rename, the name taken by another thread).
export const sendMessage = async (settings: Settings, params: SendParams): Promise<Sent> => {
  const prompt = requiredPrompt(params.message, params.content, params.attachments);
  const call = addressedCall("thread_send", params);
  const owner = async () => {
    if (call === undefined) return undefined;
    const made =
      (await recordedKey(settings.stateDir, call)) ??
      (await publishedSend(settings.stateDir, call));
    return made?.thread;
  };
  const thread = {
    address: params.thread,
    owner,
    ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
  };
  // One reading of the processes for the whole call: its admission, the status it reads, the turn
  // it opens and the runner it may start all name the same runner (process-identity.ts).
  return oneReading(() =>
    withOperation(settings, { keys: [call], thread }, (located) =>
      sendOwned(settings, params, prompt, call, targeted(located).record),
    ),
  );
};

const sendOwned = async (
  settings: Settings,
  params: SendParams,
  prompt: Prompt,
  call: Call | undefined,
  admitted: ThreadRecord,
) => {
  const delivery = params.delivery ?? "auto";
  const claim =
    call === undefined
      ? undefined
      : await claimKey(settings.stateDir, call, () => publishedSend(settings.stateDir, call));
  try {
    const original = claim?.kind === "made" ? claim.made : undefined;
    // A key indexed after the owner was looked up still names its own thread: held here too.
    if (original !== undefined && original.thread !== admitted.thread) {
      const dir = threadPath(settings.stateDir, original.thread);
      await withOperation(settings, { thread: { dir } }, () => Promise.resolve());
    }
    // The caller's scope applies to the key's original thread too, however it became known.
    const scope = params.all_scope === true;
    const { record: owner } = await locate(
      settings,
      ownerAddress(params.thread, original?.thread ?? admitted.thread, settings),
      scope,
    );
    const record = original ? owner : requireOpen(owner);
    refuseSubagentSend(record);
    if (isBorrowed(record)) requireOwner(settings, record.thread);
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
        await ensureRunner(settings, dir, original.turn_id, true, isBorrowed(owner));
      const first = await replaySend(settings, owner, original.turn_id);
      return repair ? cached(first, () => remember(settings.stateDir, call, original)) : first;
    }
    const driver = await threadDriver(record);
    // Checked before anything is published. A turn published after this check is the runner's
    // to refuse (core/turn-runner/runner.ts), and its receipt says where. A thread made before the host's
    // preset ceiling was lowered runs no new turn above it.
    requirePresetCeiling(await readCeilings(settings), {
      preset: record.permission_preset,
      extra_args: record.extra_args,
      checks: record.checks,
      env: handedNames(settings),
    });
    await checkHanded(settings, record, driver);
    await requireMcpValues(
      settings,
      record,
      params.mcp_values === undefined ? undefined : heldValueNames(params.mcp_values),
    );
    // A thread recorded before create checked its schema would spend every turn on the refusal.
    // Only a strict surface reads the stored schema here; one the system cannot read or whose
    // text is no JSON is not this check's to judge: the turn is queued and the runner settles it
    // as its error. Any other failure of the read is a defect, and fails the call.
    if (driver.capabilities.strict_schema === true) {
      const stored = await threadSchema(record).catch((error: unknown) => {
        if (isSystemError(error) || error instanceof SyntaxError) return undefined;
        throw error;
      });
      requireStrictSchema(driver, stored, true);
    }
    requireContent(driver, prompt);
    requireSender(driver, params.sender, "send");
    if (delivery === "steer") requireCapability(driver, { kind: "feature", feature: "steer" });
    return await place(settings, {
      params,
      prompt: signed(params.sender, prompt),
      delivery,
      record,
      driver,
      call,
    });
  } catch (error) {
    // A refused call made nothing, so the key goes back for a retry to use.
    if (call !== undefined && claim?.kind === "mine") await releaseKey(settings.stateDir, call);
    throw error;
  }
};

type Placing = {
  readonly params: SendParams;
  readonly prompt: Prompt;
  readonly delivery: NonNullable<SendParams["delivery"]>;
  readonly record: ThreadRecord;
  readonly driver: Driver;
  readonly call: Call | undefined;
};

const place = async (settings: Settings, placing: Placing): Promise<Sent> => {
  const { params, prompt, delivery, record, driver, call } = placing;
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
      ...prompt,
      model: record.model,
      ...(delivery === "steer" ? { delivery: "follow_up" } : {}),
      ...(params.summary === undefined ? {} : { summary: params.summary }),
      ...(call === undefined
        ? {}
        : { idempotency_key: call.key, idempotency_fingerprint: fingerprint(call) }),
    });
    return { slot: receipt.turn_id, sent: receipt };
  };
  // `auto` steers a running turn where the harness steers, and queues behind it where it does not.
  const steers =
    running !== undefined &&
    (delivery === "steer" || (delivery === "auto" && driver.capabilities.steer));
  const placed = steers ? await steer(settings, record, running, prompt, call) : await queue();
  if (call !== undefined) {
    return cached(placed.sent, () =>
      remember(settings.stateDir, call, { thread: record.thread, turn_id: placed.slot }),
    );
  }
  return placed.sent;
};
