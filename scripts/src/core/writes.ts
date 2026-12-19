import { join } from "node:path";
import { Refusal } from "./result.ts";
import { loadRecords, type ThreadRecord } from "./store.ts";
import { watchPaths } from "./tail.ts";
import { ledgerPath, sequence, StaleObservation } from "./writer-ledger.ts";
import { admit, dropLeases, otherWriters, settleLeases } from "./writers.ts";

// A resource a thread writes (a PR ref, a branch, a file path) has one live writer per state
// folder. A create that names resources is admitted one at a time through the writer ledger: it
// samples the scope's epoch, waits while another such create holds the scope, checks the live
// records, and enrols at the sampled epoch. A create that enrolled or left in between moves the
// epoch, so the check is made again; two creates naming one resource cannot both pass.

/** The writer-ledger scope a create naming writes is admitted through. */
export const writesScope = (state: string): string => join(state, "admission", "writes");

/** A resource as it is compared: trimmed, without a leading `./` or trailing slashes. */
export const normalWrite = (resource: string): string =>
  resource
    .trim()
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");

type Holder = { readonly thread: string; readonly name: string; readonly held: string[] };

const holdersOf = (records: readonly ThreadRecord[], writes: readonly string[]): Holder[] =>
  records
    .filter((record) => record.closed_at === undefined)
    .flatMap((record) => {
      const held = (record.writes ?? []).filter((resource) => writes.includes(resource));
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

/** Runs `run` as the one create admitted for `writes` (see above); none skips the admission. */
export const admitWrites = async <T>(
  state: string,
  writes: readonly string[] | undefined,
  run: () => Promise<T>,
): Promise<T> => {
  if (writes === undefined || writes.length === 0) return run();
  const dir = writesScope(state);
  for (;;) {
    const changes = watchPaths([ledgerPath(dir), state]);
    let seq: number;
    try {
      seq = sequence(dir);
      if (await otherWriters(dir)) {
        await changes.next();
        continue;
      }
      refuseHeld(await loadRecords(state), writes);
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
