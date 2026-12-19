import { existsSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { createExclusive, hasCode, now, readJson } from "../disk/files.ts";
import { compareTurnIds, isTurnId, TurnId } from "../primitives/ids.ts";
import { threadPath, withRecord, type ThreadRecord } from "./store.ts";
import { requireOpen } from "./target.ts";

export type SlotOwner =
  | string
  | { readonly stateDir: string; readonly thread: ThreadRecord["thread"] };

// Standalone queue fixtures have no thread record. SDK sends share close's lease from
// the final lifecycle check through publication, never through runner or receipt waits.
export const publishSlot = <T>(
  owner: SlotOwner,
  publish: (dir: string) => Promise<T>,
): Promise<T> => {
  if (typeof owner === "string") return publish(owner);
  return withRecord(owner.stateDir, owner.thread, async (current) => {
    requireOpen(current);
    return publish(threadPath(owner.stateDir, owner.thread));
  });
};

// A slot folder is a place in the thread's queue. It holds a turn (request.json) or a steer
// (steer.json and no request.json); a promoted steer gains request.json and becomes a turn.
export const turnFiles = (threadDir: string, turn: TurnId) => {
  const dir = join(threadDir, "turns", turn);
  return {
    dir,
    request: join(dir, "request.json"),
    result: join(dir, "result.json"),
    raw: join(dir, "raw.ndjson"),
    steps: join(dir, "steps.ndjson"),
    stderr: join(dir, "stderr.log"),
    claim: join(dir, "claim.json"),
    interrupt: join(dir, "interrupt.json"),
    interrupt_answer: join(dir, "interrupt-answer.json"),
    stopped: join(threadDir, `stopped-${turn}.json`),
    steer: join(dir, "steer.json"),
    steer_state: join(dir, "steer-state.json"),
    receipt: join(dir, "receipt.json"),
    dispatch: join(dir, "dispatch.json"),
  } as const;
};

export const listSlots = async (threadDir: string): Promise<TurnId[]> => {
  let names: string[];
  try {
    names = await readdir(join(threadDir, "turns"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
  return names.filter(isTurnId).sort(compareTurnIds);
};

// Creating the folder is the reservation, so two senders can never take the same number.
export const reserveSlot = async (threadDir: string): Promise<TurnId> => {
  // Only the `turns` folder is made here, inside the thread's own: a removed thread is not made
  // again.
  try {
    await mkdir(join(threadDir, "turns"));
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  // Imports and prior withdrawals can leave holes. Appending by count would
  // put the new message ahead of older turns still in the queue.
  const last = (await listSlots(threadDir)).at(-1);
  const highest = last === undefined ? 0n : BigInt(last.slice(1));
  for (let number = highest + 1n; ; number += 1n) {
    const slot = TurnId(`t${String(number).padStart(4, "0")}`);
    try {
      await mkdir(turnFiles(threadDir, slot).dir);
      return slot;
    } catch (error) {
      if (hasCode(error, "EEXIST")) continue;
      throw error;
    }
  }
};

// Dispatch, promotion and withdrawal contend on the same immutable decision. After takeover,
// later runners may finish a steer; after withdrawal, even a runner already scanning it may not.
export const takeSteer = async (threadDir: string, slot: TurnId): Promise<boolean> => {
  const path = turnFiles(threadDir, slot).dispatch;
  try {
    return (
      (await createExclusive(path, { taken: true })) || (await readJson(path))?.["taken"] === true
    );
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
};

// A failed create may discard a thread containing only withdrawals. A new reservation
// with no decision yet still belongs to its publisher, even before its payload appears.
export const hasRetainedSlots = async (dir: string): Promise<boolean> =>
  (await listSlots(dir)).some((slot) => {
    const files = turnFiles(dir, slot);
    if (!existsSync(files.claim) && !existsSync(files.dispatch)) return true;
    return existsSync(files.request) || existsSync(files.steer);
  });

// Keep the reservation and winning decision. A runner can still be holding a snapshot
// of this slot, and must not claim or promote it over a later message.
export const withdrawSlot = async (threadDir: string, slot: TurnId): Promise<void> => {
  const files = turnFiles(threadDir, slot);
  if ([files.claim, files.result, files.steer_state, files.receipt].some(existsSync)) return;
  if (existsSync(files.steer)) {
    if (existsSync(files.request) || !(await createExclusive(files.dispatch, { taken: false })))
      return;
    await rm(files.steer, { force: true });
  } else if (
    await createExclusive(files.claim, { intent: "cancel", pid: process.pid, at: now() })
  ) {
    await rm(files.request, { force: true });
  }
};
