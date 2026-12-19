import type { Settings } from "../core/env-secrets/env.ts";
import { withOperation } from "../core/receipts/operation.ts";
import { mkdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { storedCheck, type EnvCheck } from "../core/env-secrets/env-check.ts";
import {
  CorruptStateError,
  hasCode,
  isRecord,
  readJson,
  writeJson,
  type Json,
} from "../core/disk/files.ts";
import { indexReceipt } from "../core/receipts/receipt-index.ts";
import {
  recoveryAction,
  Refusal,
  persistenceWarning,
  receiptFrom,
  type Effect,
  type Result,
} from "../core/primitives/result.ts";
import { withPointerLock } from "./pointer-lock.ts";
import { remotesDir, removePointer, type Pointer } from "./pointers.ts";

// Which create owns a device and an idempotency key. The claim names its pointer and what that
// create asked for, and outlives the pointer: a closed thread's key is still that create's. Every
// read and change of a claim, and every decision made from one, holds the key's lock.

/** What a pointer written before fingerprints recorded of its create. */
export type Legacy = { readonly kind: string; readonly harness: string; readonly name: string };

export type KeyClaim = {
  readonly id: string;
  readonly fingerprint?: string;
  readonly legacy?: Legacy;
  readonly in_flight?: number;
  readonly effect?: "confirmed" | "unknown";
  readonly first?: Json;
  /** This create took over a key whose thread was closed: the key stays spent if it is refused. */
  readonly took_over?: true;
  /** What the first create handed over, as salted hashes: a replay with other values is refused. */
  readonly env?: EnvCheck;
};

const keyId = (pointer: Pick<Pointer, "device" | "idempotency_key">): string =>
  new Bun.CryptoHasher("sha256")
    .update(`${pointer.device}\n${pointer.idempotency_key}`)
    .digest("hex");

const claimOf = (stateDir: string, pointer: Pointer): string =>
  join(remotesDir(stateDir), "keys", keyId(pointer));

const recovery = (stateDir: string, pointer: Pointer) =>
  join(stateDir, "unindexed-receipts", `create-${keyId(pointer)}`);

const text = (json: object, name: string): string | undefined => {
  const value: unknown = Reflect.get(json, name);
  return typeof value === "string" ? value : undefined;
};

const legacyOf = (json: object): Legacy | undefined => {
  const value: unknown = Reflect.get(json, "legacy");
  if (typeof value !== "object" || value === null) return undefined;
  const [kind, harness, name] = [text(value, "kind"), text(value, "harness"), text(value, "name")];
  return kind === undefined || harness === undefined || name === undefined
    ? undefined
    : { kind, harness, name };
};

// A claim written before claims kept the fingerprint is the bare pointer id.
const parseClaim = (raw: string): KeyClaim => {
  try {
    const json: unknown = JSON.parse(raw);
    const id = typeof json === "object" && json !== null ? text(json, "id") : undefined;
    if (typeof json === "object" && json !== null && id !== undefined) {
      const fingerprint = text(json, "fingerprint");
      const legacy = legacyOf(json);
      const first: unknown = Reflect.get(json, "first");
      const env = storedCheck(Reflect.get(json, "env"));
      return {
        ...(env === undefined ? {} : { env }),
        id,
        ...(fingerprint === undefined ? {} : { fingerprint }),
        ...(legacy === undefined ? {} : { legacy }),
        ...(isRecord(first) && { first }),
        ...(typeof Reflect.get(json, "in_flight") === "number"
          ? { in_flight: Number(Reflect.get(json, "in_flight")) }
          : {}),
        ...(text(json, "effect") === "confirmed"
          ? { effect: "confirmed" }
          : text(json, "effect") === "unknown"
            ? { effect: "unknown" }
            : {}),
        ...(Reflect.get(json, "took_over") === true ? { took_over: true } : {}),
      };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { id: raw.trim() };
};

export const readClaim = async (
  stateDir: string,
  pointer: Pointer,
): Promise<KeyClaim | undefined> => {
  try {
    const claim = parseClaim(await readFile(claimOf(stateDir, pointer), "utf8"));
    if (claim.first) return claim;
    const first = await readJson(recovery(stateDir, pointer));
    return first && first["id"] === claim.id && isRecord(first["first"])
      ? { ...claim, first: first["first"], effect: "confirmed" }
      : claim;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
};

export const writeClaim = async (
  stateDir: string,
  pointer: Pointer,
  claim: KeyClaim,
): Promise<void> => {
  const path = claimOf(stateDir, pointer);
  await mkdir(dirname(path), { recursive: true });
  await writeJson(path, claim);
};

const keyDigest = (pointer: Pointer) =>
  new Bun.CryptoHasher("sha256").update(pointer.idempotency_key).digest("hex");
// Held from claim selection through publication of the receiver's first answer. A
// spelling change cannot start another dispatch while the original is waiting for its ack.
export const withCreateDispatch = <T>(
  settings: Settings,
  pointer: Pointer,
  run: () => Promise<T>,
) =>
  withOperation(settings, { pointers: [pointer.id] }, () =>
    withPointerLock(settings.stateDir, `create-dispatch-${keyDigest(pointer)}`, run),
  );

/** Runs `run` holding the lock of `pointer`'s device and key. */
export const withKey = <T>(stateDir: string, pointer: Pointer, run: () => Promise<T>) =>
  withPointerLock(stateDir, `create-key-${keyDigest(pointer)}`, run);

/** What a pointer without a fingerprint says of its create, kept once it is claimed or closed. */
export const legacyClaim = (pointer: Pointer): KeyClaim => ({
  id: pointer.id,
  legacy: { kind: pointer.kind, harness: pointer.harness, name: pointer.name },
});

/**
 * A create refused before it was asked: its pointer goes, unless another create of the key works
 * under it; its key is given back only if it was fresh (a key taken over from a closed thread
 * stays that create's).
 */
export const finishClaim = async (
  stateDir: string,
  pointer: Pointer,
  effect: Effect<Json>,
  refusedBeforeDispatch: boolean,
  fork: boolean,
) => {
  const possible = {
    device: pointer.device,
    pointer: pointer.id,
    operation: "thread_create",
    idempotency_key: pointer.idempotency_key,
    ...(fork && { cause: "fork_indeterminate" }),
  };
  // If the lock itself is unavailable, do not infer that a refused caller was alone.
  let result: Result<Json> = receiptFrom(effect, undefined, { possible });
  const warning = await persistenceWarning(() =>
    withKey(stateDir, pointer, async () => {
      const claim = await readClaim(stateDir, pointer);
      if (claim?.id !== pointer.id) return;
      const in_flight = Math.max(0, (claim.in_flight ?? 1) - 1);
      const first = claim.first ?? ("value" in effect ? effect.value : undefined);
      const state = first
        ? "confirmed"
        : (claim.effect ?? (!refusedBeforeDispatch ? "unknown" : undefined));
      const mayExist = !!state || in_flight > 0 || claim.took_over === true;
      result = receiptFrom(effect, undefined, {
        ...(first && { first }),
        ...(mayExist && { possible }),
      });
      if (state || in_flight > 0) {
        const write = () =>
          writeClaim(stateDir, pointer, {
            ...claim,
            in_flight,
            ...(state && { effect: state }),
            ...(first && { first }),
          });
        if (first) await indexReceipt(write, recovery(stateDir, pointer), { id: claim.id, first });
        else await write();
      } else {
        await removePointer(stateDir, pointer);
        if (!claim.took_over) await rm(claimOf(stateDir, pointer), { force: true });
      }
    }),
  );
  return { result, warning };
};

// Claim filenames hash the original device spelling. Preserve that spelling, under the
// same key lock, before unlinking the one live pointer that knew it.
const retiredPath = (stateDir: string, key: string) =>
  join(
    remotesDir(stateDir),
    "retired-keys",
    new Bun.CryptoHasher("sha256").update(key).digest("hex"),
  );
export const retiredDevices = async (stateDir: string, key: string): Promise<string[]> => {
  const record = await readJson(retiredPath(stateDir, key));
  if (!record) return [];
  const devices = record["devices"];
  if (!Array.isArray(devices) || !devices.every((v): v is string => typeof v === "string"))
    throw new CorruptStateError(retiredPath(stateDir, key), "has invalid device spellings");
  return devices;
};

/** Removes a closed thread's pointer; its key stays its create's, a legacy one's included. */
export const retirePointer = (stateDir: string, pointer: Pointer): Promise<void> =>
  withKey(stateDir, pointer, async () => {
    if (pointer.fingerprint === undefined && (await readClaim(stateDir, pointer)) === undefined) {
      await writeClaim(stateDir, pointer, legacyClaim(pointer));
    }
    const devices = await retiredDevices(stateDir, pointer.idempotency_key);
    if (!devices.includes(pointer.device)) {
      const path = retiredPath(stateDir, pointer.idempotency_key);
      await mkdir(dirname(path), { recursive: true });
      await writeJson(path, { devices: [...devices, pointer.device] });
    }
    await removePointer(stateDir, pointer);
  });

export const unresolved = (pointer: Pointer): Refusal => {
  const details = {
    device: pointer.device,
    pointer: pointer.id,
    last_seen: pointer.last_seen,
    idempotency_key: pointer.idempotency_key,
    operation: "thread_create",
    reason: pointer.fork ? "fork_indeterminate" : "delivery_unknown",
  };
  const next_action = recoveryAction(undefined, details);
  return new Refusal("device_unavailable", `The create on ${pointer.device} never answered.`, {
    ...(next_action && { next_action }),
    details,
  });
};
