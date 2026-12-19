import { dirname, join } from "node:path";
import { otherWriters, asWriter, workSequence, selectionDir } from "../core/process/writers.ts";
import { withOperation, type Place } from "../core/receipts/operation.ts";
import { ledgerPath, sequence, StaleObservation } from "../core/process/writer-ledger.ts";
import { watchPaths } from "../core/disk/tail.ts";

const caller = (state: string) => join(state, "admission", "caller");

// One device's local critical sections, one at a time: a close (its whole run) and a create's
// writes after the device answered (its pointer and alias), so a close never lands between those.
// A create waiting on the device holds none of it: a close of that device goes ahead meanwhile.
// It is a lock inside the calling operation (operation.ts), which holds the caller lease for it.
// Enrolment with the sampled epoch elects exactly one contender.
export const deviceLease = <T>(place: Place, device: string, run: () => Promise<T>) =>
  withOperation(place, { caller: true }, async () => {
    const dir = join(place.stateDir, "device-lifecycle", `device-${encodeURIComponent(device)}`);
    for (;;) {
      const changes = watchPaths([ledgerPath(dir), place.stateDir]);
      try {
        const seq = sequence(dir);
        if (await otherWriters(dir)) await changes.next();
        else return await asWriter(dir, run, seq);
      } catch (error) {
        if (!(error instanceof StaleObservation)) throw error;
      } finally {
        changes.close();
      }
    }
  });
export const callerQuiet = async (state: string, signal?: AbortSignal) => {
  const dir = caller(state);
  const path = ledgerPath(dir);
  for (;;) {
    const changes = watchPaths([path, dirname(path)]);
    signal?.addEventListener("abort", changes.close);
    try {
      if (signal?.aborted) return "aborted";
      const before = workSequence(dir);
      if (
        !(await otherWriters(dir)) &&
        !(await otherWriters(selectionDir(state))) &&
        before === workSequence(dir)
      )
        return before;
      await changes.next();
    } finally {
      signal?.removeEventListener("abort", changes.close);
      changes.close();
    }
  }
};
