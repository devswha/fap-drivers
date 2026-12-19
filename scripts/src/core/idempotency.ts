import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  asNumber,
  asText,
  createExclusive,
  isRecord,
  readJson,
  writeJson,
  type Json,
} from "./files.ts";
import { ThreadId, TurnId } from "./ids.ts";
import { identify, processStart } from "./lock.ts";
import { freshReading } from "./process-identity.ts";
import { Refusal } from "./result.ts";
import { indexReceipt } from "./receipt-index.ts";
import { listSlots, turnFiles } from "./slots.ts";
import { loadRecords, threadPath } from "./store.ts";
import { watchPaths } from "./tail.ts";

export type Call = { readonly op: string; readonly key: string; readonly params: unknown };
export type Made = { readonly thread: ThreadId; readonly turn_id?: TurnId; readonly first?: Json };

export const addressedCall = (
  op: string,
  params: { readonly idempotency_key?: string },
): Call | undefined =>
  params.idempotency_key === undefined ? undefined : { op, key: params.idempotency_key, params };

const sha = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

// Workspace visibility authorizes this invocation; it is not part of the mutation.
// Keep the complete params on Call for dispatch and authorization (including receipt lookup).
const requestFields = ({ op, params }: Call) => {
  if (op === "thread_create" || !isRecord(params) || !("all_scope" in params)) return params;
  const { all_scope: _scope, ...request } = params;
  return request;
};
export const fingerprint = (call: Call): string => sha(JSON.stringify(requestFields(call)));

/** Older indexed receipts and unindexed turns hashed the wire parser's thread, scope, then arguments. */
export const matchesFingerprint = (call: Call, stored: unknown): boolean => {
  if (stored === fingerprint(call)) return true;
  if (
    call.op === "thread_create" ||
    !isRecord(call.params) ||
    typeof call.params["thread"] !== "string"
  )
    return false;
  const { thread, all_scope: _scope, ...args } = call.params;
  return [false, true].some(
    (all_scope) => sha(JSON.stringify({ thread, all_scope, ...args })) === stored,
  );
};

export const conflict = (call: Call): Refusal =>
  new Refusal(
    "idempotency_conflict",
    `idempotency_key "${call.key}" was already used with different arguments.`,
    {
      next_action: "Use a new key for a different call.",
    },
  );

const slot = (stateDir: string, call: Call, dir = "idempotency"): string =>
  join(stateDir, dir, `${sha(`${call.op}\n${call.key}`)}.json`);
/** The lease scope of a key: its operation holds it from its claim to its entry (operation.ts). */
export const keyLease = (state: string, call: Call): string => slot(state, call);

/** Mine: this caller makes the call. Made: an earlier call with the key made it already. */
/** `forking`: an earlier caller started a fork under the key and its outcome is not known. */
export type KeyClaim =
  | { readonly kind: "mine"; readonly forking?: true }
  | { readonly kind: "made"; readonly made: Made; readonly recovered?: true };

// How long a caller waits for another live caller of the same key to finish.
const KEY_WAIT_MS = 120_000;

const madeOf = (stored: Json): Made | undefined => {
  const thread = asText(stored["thread"]);
  if (thread === undefined) return undefined;
  const turn = asText(stored["turn_id"]);
  return {
    thread: ThreadId(thread),
    ...(turn === undefined ? {} : { turn_id: TurnId(turn) }),
    ...(isRecord(stored["first"]) && { first: stored["first"] }),
  };
};

/** Look up by the submitted arguments, never by whoever currently owns a name. */
const keyEntry = async (stateDir: string, call: Call) => {
  const entry = await readJson(slot(stateDir, call));
  if (entry?.["thread"] !== undefined) return entry;
  return (await readJson(slot(stateDir, call, "unindexed-receipts"))) ?? entry;
};

export const recordedKey = async (stateDir: string, call: Call): Promise<Made | undefined> => {
  const stored = await keyEntry(stateDir, call);
  return stored && matchesFingerprint(call, stored["fingerprint"]) ? madeOf(stored) : undefined;
};

/**
 * Takes the key before the call is made, so two calls with one key in flight at once make it
 * once: the second waits for the first and answers what it made. A claim whose holder is gone
 * (it died before it recorded what it made) is taken over; what that holder may have published
 * is found by the caller's crash repair (publishedUnder, the thread record).
 */
export const claimKey = async (
  stateDir: string,
  call: Call,
  published?: () => Promise<Made | undefined>,
): Promise<KeyClaim> => {
  const dir = join(stateDir, "idempotency");
  await mkdir(dir, { recursive: true });
  const path = slot(stateDir, call);
  const print = fingerprint(call);
  const deadline = Date.now() + KEY_WAIT_MS;
  const me = { pending: process.pid, started_at: await processStart(process.pid) };
  for (;;) {
    const changes = watchPaths([dir]);
    try {
      const stored = await keyEntry(stateDir, call);
      if (stored === undefined) {
        if (!(await createExclusive(path, { ...me, fingerprint: print }))) continue;
        try {
          const existing = await published?.();
          return existing ? { kind: "made", made: existing, recovered: true } : { kind: "mine" };
        } catch (error) {
          await releaseKey(stateDir, call);
          throw error;
        }
      }
      if (!matchesFingerprint(call, stored["fingerprint"])) throw conflict(call);
      const refusal = stored["refusal"];
      if (
        isRecord(refusal) &&
        isRecord(refusal["details"]) &&
        typeof refusal["message"] === "string"
      ) {
        throw new Refusal("device_unavailable", refusal["message"], {
          details: refusal["details"],
        });
      }
      const made = madeOf(stored);
      if (made !== undefined) return { kind: "made", made };
      const recovered = await published?.();
      if (recovered !== undefined) return { kind: "made", made: recovered, recovered: true };
      const holder = asNumber(stored["pending"]);
      const alive =
        holder !== undefined &&
        (await freshReading(() => identify(holder, asText(stored["started_at"])))) !== "gone";
      // A fork whose maker died, or failed after asking for the copy, may have made it: this
      // caller takes the claim over still marked, so the create can look for what was published.
      if (stored["forking"] !== undefined && (!alive || stored["indeterminate"] !== undefined)) {
        await writeJson(path, { ...me, fingerprint: print, forking: true });
        return { kind: "mine", forking: true };
      }
      if (!alive) {
        await rm(path, { force: true });
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Refusal(
          "idempotency_conflict",
          `idempotency_key "${call.key}" is held by a call that is still running.`,
          { next_action: "Retry once that call has returned." },
        );
      }
      await changes.next();
    } finally {
      changes.close();
    }
  }
};

/** Marks this caller's claim as running a fork, before the harness is asked for the copy. */
export const markForking = async (stateDir: string, call: Call): Promise<void> => {
  const path = slot(stateDir, call);
  const stored = await readJson(path);
  if (stored === undefined || stored["pending"] !== process.pid) return;
  await writeJson(path, { ...stored, forking: true });
};

/** Whether this key's claim records a fork that was asked for. */
export const forkAsked = async (stateDir: string, call: Call): Promise<boolean> =>
  (await readJson(slot(stateDir, call)))?.["forking"] !== undefined;

/** The fork under this claim failed after the copy was asked for: no retry may ask again. */
export const markIndeterminate = async (stateDir: string, call: Call): Promise<void> => {
  const path = slot(stateDir, call);
  const stored = await readJson(path);
  if (stored === undefined || madeOf(stored) !== undefined) return;
  await writeJson(path, { fingerprint: fingerprint(call), forking: true, indeterminate: true });
};

/** Persist a confirmed partial copy or an unconfirmed setter as evidence, not as a free key. */
export const rememberRefusal = (stateDir: string, call: Call, error: Refusal) =>
  storeEntry(stateDir, call, { fingerprint: fingerprint(call), refusal: error.body });

export const forkIndeterminate = (call: Call): Refusal =>
  new Refusal(
    "idempotency_conflict",
    `The fork made under idempotency_key "${call.key}" stopped after the copy was asked for; its outcome is unknown.`,
    {
      details: { reason: "fork_indeterminate" },
    },
  );

/** Gives back a claim whose call made nothing (it was refused), so a retry makes the call. */
export const releaseKey = async (stateDir: string, call: Call): Promise<void> => {
  const path = slot(stateDir, call);
  const stored = await readJson(path);
  const clean = stored !== undefined && stored["forking"] === undefined;
  if (clean && madeOf(stored) === undefined && stored["pending"] === process.pid) {
    await rm(path, { force: true });
  }
};

const storeEntry = (stateDir: string, call: Call, entry: Json) =>
  indexReceipt(
    async () => {
      await mkdir(join(stateDir, "idempotency"), { recursive: true });
      await writeJson(slot(stateDir, call), entry);
    },
    slot(stateDir, call, "unindexed-receipts"),
    entry,
  );

export const remember = (stateDir: string, call: Call, made: Made) =>
  storeEntry(stateDir, call, { ...made, fingerprint: fingerprint(call) });

// The index is written after a turn or a steer is placed, so a sender that died before then left
// its key and its fingerprint only inside the request or the steer it published. The slot
// published under the key is found by scanning the thread's slots, a retry with other arguments
// is refused as a recalled one is, and the caller repairs the index entry the dead sender never
// wrote.
export const publishedUnder = async (
  threadDir: string,
  call: Call,
  matchingOnly = false,
): Promise<TurnId | undefined> => {
  for (const turn of await listSlots(threadDir)) {
    const files = turnFiles(threadDir, turn);
    // Promotion adds request.json but never changes which send owns the slot.
    const stored = (await readJson(files.steer)) ?? (await readJson(files.request));
    if (asText(stored?.["idempotency_key"]) !== call.key) continue;
    if (!matchesFingerprint(call, stored?.["idempotency_fingerprint"])) {
      if (matchingOnly) continue;
      throw conflict(call);
    }
    return turn;
  }
  return undefined;
};

export const publishedSend = async (
  stateDir: string,
  call: Call,
  matchingOnly = false,
): Promise<Made | undefined> => {
  for (const record of await loadRecords(stateDir)) {
    const turn_id = await publishedUnder(threadPath(stateDir, record.thread), call, matchingOnly);
    if (turn_id !== undefined) return { thread: record.thread, turn_id };
  }
  return undefined;
};
