import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hasCode, isRecord } from "../disk/files.ts";
import { identify, processStart } from "./process-identity.ts";
import { watchPaths } from "../disk/tail.ts";
import { ledgerPath, StaleObservation, enrol, holders, retire, sequence } from "./writer-ledger.ts";

// Readers of stores made by earlier versions also honour their per-thread markers.
export const writersDir = (dir: string): string => join(dir, "writers");
let identity: Promise<string | undefined> | undefined;
// Leases this process could not let go of because the ledger could not be written (a read-only
// state folder). They hold nothing any more: this process skips them when it looks for other
// writers, and retires them once the ledger can be written again. Another process's holders are
// never touched by this, live or not.
const orphaned = new Map<string, string>();
const leaveHeld = (held: { readonly leave: () => void }, dir: string, token: string): unknown => {
  try {
    held.leave();
    return undefined;
  } catch (error) {
    orphaned.set(token, dir);
    return error;
  }
};
const recoverOrphans = (): void => {
  for (const [token, dir] of orphaned) {
    try {
      retire(dir, token);
      orphaned.delete(token);
    } catch (error) {
      // Still not writable: the next attempt (the next lease or look) tries again.
      if (!isRecord(error) || typeof error["code"] !== "string") throw error;
    }
  }
};
// A call whose work was decided keeps its answer when its lease cannot be released: the failure
// is that answer's warning, not a second verdict. An answer with no room for one (not an object)
// cannot carry it, and the failure is thrown.
const decided = <T>(value: T, failure: unknown): T => {
  if (failure === undefined) return value;
  if (typeof value !== "object" || value === null) throw failure;
  const earlier: unknown = Reflect.get(value, "warning");
  const reason =
    failure instanceof Error ? `${failure.name}: ${failure.message}` : JSON.stringify(failure);
  const note = `A writer lease was not released (it is recovered later): ${reason}`;
  return Object.assign(value, {
    warning: typeof earlier === "string" ? `${earlier}; ${note}` : note,
  });
};
export const selectionDir = (state: string) => join(state, "admission", "selecting");
const selection = new AsyncLocalStorage<{ state: string; release: () => void }>();
// Cover the lookup, including routing through pointers. Once the specific owner is
// enrolled, only that resource needs to wait. A failed lookup releases in finally.
export const selecting = async <T>(
  state: string,
  run: () => Promise<T>,
  creating = false,
): Promise<T> => {
  if (selection.getStore()?.state === state) return run();
  if (!existsSync(state)) {
    if (!creating) return run();
    mkdirSync(state, { recursive: true });
  }
  recoverOrphans();
  const token = Bun.randomUUIDv7();
  const held = enrol(selectionDir(state), token);
  let live = true;
  let failure: unknown;
  const release = () => {
    if (live) {
      live = false;
      failure = leaveHeld(held, selectionDir(state), token);
    }
  };
  let value: T;
  try {
    identity ??= processStart(process.pid);
    const start = await identity;
    if (start !== undefined) held.identify(start);
    value = await selection.run({ state, release }, run);
  } finally {
    release();
  }
  return decided(value, failure);
};
export const workSequence = (dir: string) =>
  sequence(dir) + sequence(selectionDir(dirname(dirname(dir))));
export const endSelection = (state: string) => {
  const pending = selection.getStore();
  if (pending?.state === state) pending.release();
};
/** A held writer lease; `release` answers the failure to let go of it, if any (never throws). */
export type Lease = { readonly dir: string; readonly release: () => unknown };

// Registers this process as a writer of `dir` (refused with StaleObservation when `expected` is
// not the scope's epoch any more). A lease of what the call selected (a thread, a pointer) ends
// the caller's selection: from here on the call owns it. A key's lease and the caller lease do
// not, so a lookup made after them is still covered by the selection.
export const admit = async (dir: string, expected?: number): Promise<Lease> => {
  recoverOrphans();
  const token = Bun.randomUUIDv7();
  const held = enrol(dir, token, expected);
  try {
    const state = dirname(dirname(dir));
    const selected =
      dirname(dir) !== join(state, "idempotency") && dirname(dir) !== join(state, "admission");
    if (selected) endSelection(state);
    identity ??= processStart(process.pid);
    const start = await identity;
    if (start !== undefined) held.identify(start);
  } catch (error) {
    leaveHeld(held, dir, token);
    throw error;
  }
  return { dir, release: () => leaveHeld(held, dir, token) };
};

/** Keeps a decided answer over the failures to release its leases (see `decided`). */
export const settleLeases = <T>(value: T, leases: readonly Lease[]): T =>
  leases.toReversed().reduce((answer, lease) => decided(answer, lease.release()), value);

/** Releases leases after a failure; the failure stays the verdict. */
export const dropLeases = (leases: readonly Lease[]): void => {
  for (const lease of leases.toReversed()) lease.release();
};

// One whole-run scope: a runner's run, a reader's recovery, a device's local lock.
export const asWriter = async <T>(
  dir: string,
  run: () => Promise<T>,
  expected?: number,
): Promise<T> => {
  const lease = await admit(dir, expected);
  let value: T;
  try {
    value = await run();
  } catch (error) {
    dropLeases([lease]);
    throw error;
  }
  return settleLeases(value, [lease]);
};
export const otherWriters = async (dir: string, except?: string): Promise<boolean> => {
  recoverOrphans();
  for (const row of holders(dir)) {
    if (row.token === except || (row.pid === process.pid && orphaned.has(row.token))) continue;
    // Without a start time a live pid has unknown identity: it still owns its writes.
    if ((await identify(row.pid, row.start ?? undefined)) !== "gone") return true;
    retire(dir, row.token);
  }
  try {
    for (const name of await readdir(writersDir(dir))) {
      const pid = Number(name.split("-")[0]);
      if (name !== except && pid > 0 && (await identify(pid, undefined)) !== "gone") return true;
    }
  } catch (error) {
    if (!hasCode(error, "ENOENT") && !hasCode(error, "ENOTDIR")) throw error;
  }
  return false;
};

/**
 * Runs `run` as the one holder of the writer-ledger scope `dir`, after `check` passed at the epoch
 * the lease is enrolled at: it waits while another holder runs, and checks again when someone
 * enrolled in between. Any check-then-act on shared files (the writes admission, a rate limit)
 * goes through here, so two callers never both pass one check.
 */
export const exclusively = async <T>(
  dir: string,
  watched: readonly string[],
  check: () => Promise<void>,
  run: () => Promise<T>,
): Promise<T> => {
  for (;;) {
    const changes = watchPaths([ledgerPath(dir), ...watched]);
    let seq: number;
    try {
      seq = sequence(dir);
      if (await otherWriters(dir)) {
        await changes.next();
        continue;
      }
      await check();
    } finally {
      changes.close();
    }
    let lease: Awaited<ReturnType<typeof admit>>;
    try {
      lease = await admit(dir, seq);
    } catch (error) {
      if (error instanceof StaleObservation) continue;
      throw error;
    }
    let value: T;
    try {
      value = await run();
    } catch (error) {
      dropLeases([lease]);
      throw error;
    }
    return settleLeases(value, [lease]);
  }
};
