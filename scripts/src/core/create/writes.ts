import { join } from "node:path";
import { Refusal } from "../primitives/result.ts";
import { nodeId } from "../thread-store/origin.ts";
import { loadRecords, saveRecord, type ThreadRecord } from "../thread-store/store.ts";
import { watchPaths } from "../disk/tail.ts";
import { ledgerPath, sequence, StaleObservation } from "../process/writer-ledger.ts";
import { admit, dropLeases, otherWriters, settleLeases } from "../process/writers.ts";

// A resource a thread writes (a PR ref, a branch, a file path) has one live writer per state
// folder. A create that names resources is admitted one at a time through the writer ledger: it
// samples the scope's epoch, waits while another such create holds the scope, checks the live
// records, and enrols at the sampled epoch. A create that enrolled or left in between moves the
// epoch, so the check is made again; two creates naming one resource cannot both pass.

/** The writer-ledger scope a create naming writes is admitted through. */
export const writesScope = (state: string): string => join(state, "admission", "writes");

// A GitHub pull request or issue, `owner/repo#n`: GitHub reads owner and repo case-insensitively.
const GITHUB_REF = /^[^/\s#]+\/[^/\s#]+#\d+$/;

/**
 * A resource as it is compared: trimmed, without a leading `./` or trailing slashes, and an
 * `owner/repo#n` reference in lower case (a branch or a path keeps its case).
 */
export const normalWrite = (resource: string): string => {
  const trimmed = resource
    .trim()
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  return GITHUB_REF.test(trimmed) ? trimmed.toLowerCase() : trimmed;
};

// A record written before references were lower-cased is compared as it would be spelled now.
const heldBy = (record: ThreadRecord): string[] => (record.writes ?? []).map(normalWrite);

type Holder = { readonly thread: string; readonly name: string; readonly held: string[] };

const holdersOf = (records: readonly ThreadRecord[], writes: readonly string[]): Holder[] =>
  records
    .filter((record) => record.closed_at === undefined)
    .flatMap((record) => {
      const held = heldBy(record).filter((resource) => writes.includes(resource));
      return held.length === 0 ? [] : [{ thread: record.thread, name: record.name, held }];
    });

const refuseHeld = (records: readonly ThreadRecord[], writes: readonly string[]): void => {
  const holders = holdersOf(records, writes);
  const first = holders[0];
  if (first === undefined) return;
  const held = [...new Set(holders.flatMap((holder) => holder.held))];
  throw new Refusal(
    "writes_held",
    `Thread ${first.thread} ("${first.name}") already writes ${first.held.join(", ")}.`,
    {
      next_action:
        "Close the holding thread with thread_close once its work is done, or pass writes no live thread holds.",
      details: { held, holder: first.thread, holders },
    },
  );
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

// A create and a handoff both pass through the writes scope, so neither sees the other half done.
const inWritesScope = <T>(
  state: string,
  check: (records: readonly ThreadRecord[]) => void,
  run: () => Promise<T>,
): Promise<T> =>
  exclusively(writesScope(state), [state], async () => check(await loadRecords(state)), run);

/** Runs `run` as the one create admitted for `writes` (see above); none skips the admission. */
export const admitWrites = async <T>(
  state: string,
  writes: readonly string[] | undefined,
  run: () => Promise<T>,
): Promise<T> =>
  writes === undefined || writes.length === 0
    ? run()
    : inWritesScope(state, (records) => refuseHeld(records, writes), run);

export type HandedOver = { readonly resource: string; readonly from: string; readonly to: string };

const live = (records: readonly ThreadRecord[]) =>
  records.filter((record) => record.closed_at === undefined);

// Who may hand a resource on: the thread that holds it, or whoever created that thread (its
// origin's creator, the lead that gave it the work). Anyone else is refused and nothing moves.
const refuseOthers = (holder: ThreadRecord, caller: string, machine: string): void => {
  if (caller === nodeId(machine, holder.thread) || caller === holder.origin?.by.id) return;
  throw new Refusal("scope_denied", `Only thread ${holder.thread} or its creator may hand it on.`, {
    next_action: "Ask the holding thread, or the session that created it, to make the handoff.",
    details: { reason: "not_permitted", holder: holder.thread },
  });
};

/**
 * Moves one resource from the live thread that writes it to the live thread `to` (an id or a
 * name), inside the writes scope, when `caller` (an origin's creator id) is that holder or its
 * creator. The new holder gains it before the old one loses it, so a failure between the two
 * saves leaves it held twice (still refused to a third), never by nobody.
 */
export const handoffWrites = (
  state: string,
  given: string,
  to: string,
  caller: { readonly id: string; readonly machine: string },
): Promise<HandedOver> => {
  const resource = normalWrite(given);
  return inWritesScope(
    state,
    () => undefined,
    async () => {
      const records = live(await loadRecords(state));
      const holders = records.filter((record) => heldBy(record).includes(resource));
      if (holders.length === 0)
        throw new Refusal("not_found", `No live thread writes ${resource}.`, {
          next_action: "Pass the resource as the holder's writes name it (thread_read shows them).",
        });
      const target = records.find((record) => record.thread === to || record.name === to);
      if (target === undefined)
        throw new Refusal("not_found", `No live thread is ${to}.`, {
          next_action: "Name a live thread by its id or name, as thread_list shows it.",
        });
      // After a handoff left two holders, handing it to one of them moves it from the other.
      const holder = holders.find((record) => record.thread !== target.thread);
      if (holder === undefined)
        throw new Refusal(
          "invalid_arguments",
          `Thread ${target.thread} already writes ${resource}.`,
          {
            next_action: "Name the thread that should write it from now on.",
          },
        );
      refuseOthers(holder, caller.id, caller.machine);
      await saveRecord(state, { ...target, writes: [...new Set([...heldBy(target), resource])] });
      try {
        await saveRecord(state, {
          ...holder,
          writes: heldBy(holder).filter((each) => each !== resource),
        });
      } catch (error) {
        // The new holder already has it: until one of them closes, both hold it (a third is still
        // refused). Say so as an answer instead of a thrown file error.
        throw new Refusal(
          "writes_held",
          `${resource} is now written by both ${holder.thread} and ${target.thread}: the old holder's record could not be saved (${String(error)}).`,
          {
            next_action: `Close ${holder.thread} with thread_close, or call writes_handoff again.`,
            details: { reason: "handoff_partial", holders: [holder.thread, target.thread] },
          },
        );
      }
      return { resource, from: holder.thread, to: target.thread };
    },
  );
};
