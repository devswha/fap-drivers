import type { CreateInput } from "../core/create-params.ts";
import type { Settings } from "../core/env.ts";
import { asText, now, type Json } from "../core/files.ts";
import { handedCheck, refuseOtherValues } from "../core/handed.ts";
import { conflict } from "../core/idempotency.ts";
import { persistenceWarning, receiptFrom, Refusal, type Effect } from "../core/result.ts";
import { outcomeOf } from "./omo-outcome.ts";
import {
  finishClaim,
  legacyClaim,
  readClaim,
  withKey,
  writeClaim,
  type KeyClaim,
} from "./pointer-claims.ts";
import {
  loadPointers,
  readPointer,
  refreshPointer,
  savePointer,
  type Pointer,
} from "./pointers.ts";

// The write-ahead pointer of a device create, shared by the reach and the thread tools: one per
// device and idempotency key, kept for that key's arguments only.

const IGNORED = new Set(["idempotency_key", "origin"]);

/** What a create asks for, whichever way it travels: a later create of its key must match it. */
export const createFingerprint = (
  input: CreateInput,
  { kind, harness, device }: Pick<Pointer, "kind" | "harness" | "device">,
): string => {
  const asked = Object.entries({ ...input, kind, harness, device })
    .filter(([name, value]) => value !== undefined && !IGNORED.has(name))
    .sort(([a], [b]) => a.localeCompare(b));
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(asked)).digest("hex");
};

const checkNames = (pointers: readonly Pointer[], name: string, alias?: string): void => {
  const holder = pointers.find(
    (pointer) =>
      pointer.state !== "gone" &&
      (pointer.name === name || (alias !== undefined && pointer.alias === alias)),
  );
  if (holder === undefined) return;
  throw new Refusal("name_conflict", `A device thread named "${holder.name}" already exists.`, {
    details: { holder: holder.id, device: holder.device },
  });
};

type Draft = Pointer & { readonly fingerprint: string };

const envClaim = (settings: Settings) => {
  const env = handedCheck(settings);
  return env === undefined ? {} : { env };
};
type Ownership = { readonly pointer: Pointer; readonly first?: Json };

// A create matches the one that holds its key by that create's fingerprint, or, for a pointer
// written before fingerprints, by what it recorded: its transport, its harness and exactly the
// name it was given (a create that leaves the name out is another request).
const sameCreate = (claim: KeyClaim | undefined, earlier: Pointer | undefined, draft: Draft) => {
  const fingerprint = earlier?.fingerprint ?? claim?.fingerprint;
  if (fingerprint !== undefined) return fingerprint === draft.fingerprint;
  const legacy = claim?.legacy ?? (earlier === undefined ? undefined : legacyClaim(earlier).legacy);
  return (
    legacy !== undefined &&
    legacy.kind === draft.kind &&
    legacy.harness === draft.harness &&
    legacy.name === draft.name
  );
};

// A pointer written before claims existed holds its key by itself.
const legacyHolder = (pointers: readonly Pointer[], draft: Draft): Pointer | undefined =>
  pointers.find(
    (pointer) =>
      pointer.fingerprint === undefined &&
      pointer.device === draft.device &&
      pointer.idempotency_key === draft.idempotency_key,
  );

/**
 * The pointer this create works under: the one the key's create made, when this asks for the same
 * thing, else `draft`, saved and claimed. Decided in one step under the key's lock, from the claim
 * and its pointer as they are on disk. Any other arguments under a used key are refused before
 * anything is asked of the device, a key whose thread was closed included.
 */
export const ownPointer = (settings: Settings, draft: Draft, input: CreateInput) =>
  withKey(settings.stateDir, draft, async (): Promise<Ownership> => {
    const { stateDir } = settings;
    const refuse = () =>
      conflict({ op: "thread_create", key: draft.idempotency_key, params: input });
    const pointers = await loadPointers(stateDir);
    const claim = await readClaim(stateDir, draft);
    const earlier =
      claim === undefined ? legacyHolder(pointers, draft) : await readPointer(stateDir, claim.id);
    if (earlier !== undefined) {
      if (!sameCreate(claim, earlier, draft)) throw refuse();
      const held = claim ?? legacyClaim(earlier);
      refuseOtherValues(settings, held.env);
      if (held.first) return { pointer: earlier, first: held.first };
      // An older claim has no count: no evidence its original create was refused.
      await writeClaim(stateDir, draft, {
        ...held,
        in_flight: (held.in_flight ?? 0) + 1,
        ...(held.in_flight === undefined
          ? { effect: earlier.thread === undefined ? "unknown" : "confirmed" }
          : {}),
      });
      return { pointer: earlier };
    }
    // A claim whose pointer is gone is a closed thread's: only its own create may take the key.
    if (claim !== undefined && !sameCreate(claim, undefined, draft)) throw refuse();
    if (claim?.first) {
      refuseOtherValues(settings, claim.env);
      return { pointer: { ...draft, id: claim.id }, first: claim.first };
    }
    checkNames(pointers, draft.name, draft.alias);
    await savePointer(stateDir, draft);
    await writeClaim(stateDir, draft, {
      id: draft.id,
      fingerprint: draft.fingerprint,
      in_flight: 1,
      ...(claim === undefined ? {} : { took_over: true }),
      ...envClaim(settings),
    });
    return { pointer: draft };
  });

/** The generation, not the last caller to answer, owns the result. */
export const createAnswer = async (
  settings: Settings,
  owner: Ownership,
  fork: boolean,
  ask: () => Promise<Json>,
): Promise<Json> => {
  if (owner.first) return receiptFrom(undefined, undefined, { first: owner.first });
  let effect: Effect<Json>;
  let refusedBeforeDispatch = false;
  try {
    effect = { value: await ask() };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    refusedBeforeDispatch = outcomeOf("create", error) === "not_delivered";
    const { details } = error.body;
    const thread = asText(details?.["thread"]) ?? asText(details?.["stored"]);
    effect = { error: thread ? { ...error.body, details: { ...details, thread } } : error.body };
  }
  const { pointer } = owner;
  const { result, warning } = await finishClaim(
    settings.stateDir,
    pointer,
    effect,
    refusedBeforeDispatch,
    fork,
  );
  if (result.kind === "ok") return receiptFrom({ value: result }, warning);
  const details = result.error.details;
  const thread = asText(details?.["thread"]) ?? asText(details?.["stored"]);
  const local =
    thread &&
    (await persistenceWarning(() =>
      refreshPointer(settings.stateDir, pointer, { thread, state: "open", last_seen: now() }),
    ));
  const { error } = receiptFrom({ error: result.error }, warning ?? local);
  throw new Refusal(error.code, error.message, error);
};
