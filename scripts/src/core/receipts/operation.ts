import type { Settings } from "../env-secrets/env.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { keyLease, type Call } from "./idempotency.ts";
import { loadRecords, threadPath } from "../thread-store/store.ts";
import { findId, ownerAddress, locate, type Located } from "../thread-store/target.ts";
import { StaleObservation, threadEpochs } from "../process/writer-ledger.ts";
import { admit, dropLeases, settleLeases, type Lease } from "../process/writers.ts";

// The writer scope of one operation (sisyphuslabs/omo-harness-skill#16). Everything a call may still write (the thread's files,
// its key's entry, the caller's pointers, forwarded keys, receipts and locks) is written inside
// it: its leases are taken when the operation reaches what it changes, and all of them are let go
// only when the operation returns, whether it answers, refuses or fails. A reader answers `idle`
// only with no such lease held, so no write of the operation can follow that answer.
//
// A nested call adds what it reaches to the operation it runs in: its leases are held until that
// outer operation returns, never released when the nested call does.

/** Where a call looks threads up: the state folder and the caller's workspace. */
export type Place = Pick<Settings, "stateDir" | "workspace" | "received" | "selected">;

export type ThreadTarget =
  /** A thread known by its folder, admitted at the scope's epoch `expected` when given. */
  | { readonly dir: string; readonly expected?: number }
  /**
   * A thread named by an address, resolved under the caller's selection. `owner`, when it names a
   * thread, wins over the address: a key already used belongs to the thread it was used on.
   */
  | {
      readonly address: string;
      readonly all_scope?: boolean;
      readonly owner?: () => Promise<string | undefined>;
    };

export type Scope = {
  readonly keys?: readonly (Call | undefined)[];
  /** Caller-side records: pointers, forwarded keys and their receipts and locks. */
  readonly caller?: boolean;
  readonly pointers?: readonly string[];
  /** The link record of each device named: what this caller learned about that device. */
  readonly links?: readonly string[];
  readonly thread?: ThreadTarget;
};

/** The thread an operation named by address (always found: its lookup refuses otherwise). */
export const targeted = (located: Located | undefined): Located => {
  if (located === undefined) throw new TypeError("this operation named no thread by address");
  return located;
};

type Running = { readonly state: string; readonly leases: Lease[] };
const running = new AsyncLocalStorage<Running>();

const hold = async (op: Running, dir: string, expected?: number) => {
  if (op.leases.some((lease) => lease.dir === dir)) return;
  op.leases.push(await admit(dir, expected));
};

// The address is looked up, then its thread admitted at the epochs read before the lookup: a
// rename or a new writer in between makes the admission stale, and the lookup is made again.
const holdThread = async (op: Running, place: Place, target: ThreadTarget) => {
  if ("dir" in target) {
    await hold(op, target.dir, target.expected);
    return undefined;
  }
  // The owner picks the thread; the caller's scope still decides whether it may see it.
  const owner = await target.owner?.();
  const address = owner === undefined ? target.address : ownerAddress(target.address, owner, place);
  const all = target.all_scope === true;
  for (;;) {
    const epochs = threadEpochs(place.stateDir);
    const { record } = await locate(place, address, all);
    try {
      await hold(op, threadPath(place.stateDir, record.thread), epochs.get(record.thread) ?? 0);
    } catch (error) {
      if (!(error instanceof StaleObservation)) throw error;
      continue;
    }
    const records = await loadRecords(place.stateDir);
    const current = findId(records, record.thread, { workspace: place.workspace, all });
    return { record: current, others: records.filter((other) => other.thread !== record.thread) };
  }
};

const holdAll = async (op: Running, place: Place, scope: Scope) => {
  const caller = scope.caller === true || (scope.pointers?.length ?? 0) > 0;
  const links = scope.links ?? [];
  if (caller || links.length > 0 || scope.keys?.some((call) => call !== undefined))
    await mkdir(place.stateDir, { recursive: true });
  if (caller) {
    await hold(op, join(place.stateDir, "admission", "caller"));
  }
  for (const id of [...(scope.pointers ?? [])].sort())
    await hold(op, join(place.stateDir, "remotes", id));
  for (const device of [...links].sort()) await hold(op, join(place.stateDir, "links", device));
  for (const call of scope.keys ?? [])
    if (call !== undefined) await hold(op, keyLease(place.stateDir, call));
  return scope.thread === undefined ? undefined : holdThread(op, place, scope.thread);
};

/**
 * Runs `run` as one operation holding `scope` (see above); `run` is handed the thread the scope
 * named, as it is now, when it named one by address. Inside a running operation of the same state
 * folder this adds `scope` to it instead.
 */
export const withOperation = async <T>(
  place: Place,
  scope: Scope,
  run: (located: Located | undefined) => Promise<T>,
): Promise<T> => {
  const outer = running.getStore();
  if (outer?.state === place.stateDir) return run(await holdAll(outer, place, scope));
  const op: Running = { state: place.stateDir, leases: [] };
  let value: T;
  try {
    value = await running.run(op, async () => run(await holdAll(op, place, scope)));
  } catch (error) {
    dropLeases(op.leases);
    throw error;
  }
  return settleLeases(value, op.leases);
};
