import { existsSync } from "node:fs";
import type { Driver } from "../../driver-kit/contract.ts";
import type { Prompt } from "../content/content.ts";
import type { Created } from "./create.ts";
import type { CreateInput } from "./create-params.ts";
import { requireSharedEnv, threadDriver } from "../drivers/drivers.ts";
import type { Settings } from "../env-secrets/env.ts";
import { checkHanded } from "../calls/handed.ts";
import {
  conflict,
  matchesFingerprint,
  remember,
  type Call,
  type Made,
} from "../receipts/idempotency.ts";
import { TurnId } from "../primitives/ids.ts";
import { ensureRunner } from "../turn-runner/launch.ts";
import { cached, receiptFrom, Refusal } from "../primitives/result.ts";
import { deliver } from "../calls/send.ts";
import { replayReceipt } from "../receipts/receipts.ts";
import { turnFiles } from "../thread-store/slots.ts";
import { loadRecords, threadPath, type ThreadRecord } from "../thread-store/store.ts";
import { threadView } from "../views/views.ts";
import { firstView } from "../views/view-codec.ts";
import { isRecord } from "../disk/files.ts";
import { locate } from "../thread-store/target.ts";

// What a create's idempotency key already stored here: the thread record is written under the key
// before its first turn, and the key's index entry only once the create answered.

const recordUnder = async (settings: Settings, key: string) =>
  (await loadRecords(settings.stateDir)).find((record) => record.idempotency_key === key);

// The same key on another device is another call, so the device is part of what is compared.
// Who makes the call is not: a retry from another process is still the same create.
export const createCall = (input: CreateInput, device: string | undefined): Call | undefined => {
  if (input.idempotency_key === undefined) return undefined;
  const asked = { ...input, origin: undefined };
  const params = device === undefined ? asked : { ...asked, device };
  return { op: "thread_create", key: input.idempotency_key, params };
};

export const rememberCreated = (settings: Settings, call: Call, created: Created) =>
  cached(created, () =>
    remember(settings.stateDir, call, {
      thread: created.thread.thread,
      ...(created.prompt && { turn_id: created.prompt.turn_id }),
      first: created,
    }),
  );

export const originalCreate = async (
  settings: Settings,
  made: Made,
  driver: Driver,
): Promise<Created> => {
  const { record } = await locate(settings, made.thread, false);
  // An answer an earlier call got is no answer for values its live runner was not started with.
  await checkHanded(settings, record, driver);
  // An unfinished first turn of that key gets a runner again, as a replayed send does.
  const dir = threadPath(settings.stateDir, record.thread);
  if (made.turn_id !== undefined && !existsSync(turnFiles(dir, made.turn_id).result))
    await ensureRunner(settings, dir, made.turn_id, true);
  const skipped = made.first?.["skipped"];
  const first = {
    thread: made.first ? firstView(made.first) : await threadView(settings.stateDir, record),
    ...(made.turn_id && { prompt: replayReceipt(settings, record, made.turn_id) }),
    ...(Array.isArray(skipped) && {
      skipped: skipped.flatMap((row: unknown) =>
        isRecord(row) && typeof row["path"] === "string" && typeof row["reason"] === "string"
          ? [{ path: row["path"], reason: row["reason"] }]
          : [],
      ),
    }),
  };
  return receiptFrom(undefined, undefined, { first });
};

// A caller that died before the index entry left its key only in the thread record. A retry finds
// that thread (findBuilt), finishes what the dead caller did not (its first turn with `message`,
// its runner), writes the index entry and answers as for the first call (finishBuilt). The caller
// holds the thread as a writer throughout (createThread).
export const findBuilt = (settings: Settings, call: Call) => recordUnder(settings, call.key);

export const finishBuilt = async (
  settings: Settings,
  call: Call,
  prompt: Prompt | undefined,
  record: ThreadRecord,
): Promise<Created> => {
  if (!matchesFingerprint(call, record.idempotency_fingerprint)) throw conflict(call);
  await checkHanded(settings, record, await threadDriver(record));
  const dir = threadPath(settings.stateDir, record.thread);
  const first = TurnId("t0001");
  let turn_id: TurnId | undefined;
  if (existsSync(turnFiles(dir, first).request)) {
    await requireSharedEnv(settings, record);
    await ensureRunner(settings, dir, first, true);
    turn_id = first;
  } else if (prompt !== undefined) {
    const driver = await threadDriver(record);
    turn_id = (await deliver(settings, record, driver, { ...prompt, model: record.model })).turn_id;
  }
  return rememberCreated(settings, call, {
    thread: await threadView(settings.stateDir, record),
    ...(turn_id === undefined ? {} : { prompt: replayReceipt(settings, record, turn_id) }),
  });
};

/**
 * A create another machine forwarded here says what it kept when it fails (`stored`): the thread
 * this create stored under its key, its first turn included, which the key replays; or nothing
 * (`null`), however another create's thread holds the key. An answer a further hop gave stands.
 */
export const keptBy = async (
  settings: Settings,
  input: CreateInput,
  error: Refusal,
): Promise<Refusal> => {
  const { code, message, next_action, details } = error.body;
  const call = createCall(input, undefined);
  if (call === undefined || details?.["stored"] !== undefined) return error;
  // A fork the receiver asked for and lost is its own evidence: no thread record says otherwise.
  if (details?.["reason"] === "fork_indeterminate") return error;
  const kept = await recordUnder(settings, call.key);
  const mine =
    kept !== undefined && matchesFingerprint(call, kept.idempotency_fingerprint)
      ? kept.thread
      : null;
  return new Refusal(code, message, {
    ...(next_action === undefined ? {} : { next_action }),
    details: { ...details, stored: mine },
  });
};
