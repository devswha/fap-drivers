import { rm } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { contextFile } from "../drivers/context.ts";
import { CorruptStateError, now, readJson, writeJson } from "../disk/files.ts";
import { isTurnId, type TurnId } from "../primitives/ids.ts";
import { cached } from "../primitives/result.ts";
import { saveRecord, threadPath, type ThreadRecord } from "../thread-store/store.ts";
import type { Closed } from "./close.ts";

// closing/ exists before contacting the receiver. A confirmation there lets a later closer
// finish local cleanup without issuing a second remote close.
export const closeCache = (stateDir: string, record: ThreadRecord) => {
  const dir = threadPath(stateDir, record.thread);
  const handover = record.handover_dir;
  const outside = handover !== undefined && relative(dir, handover);
  if (outside !== false && (outside.startsWith("..") || isAbsolute(outside)))
    throw new CorruptStateError(join(dir, "thread.json"), "names a handover folder outside it");
  const marker = join(dir, "closing", "confirmed.json");
  const finalize = async () => {
    if (handover !== undefined) await rm(join(dir, "handover"), { recursive: true, force: true });
    await rm(contextFile(dir), { force: true });
    const at = now();
    await saveRecord(stateDir, { ...record, closed_at: at, updated_at: at });
  };
  return {
    finalize,
    confirmed: (closed: Closed) =>
      cached(closed, async () => {
        await writeJson(marker, closed);
        await finalize();
      }),
    resume: async () => {
      const stored = await readJson(marker);
      if (stored === undefined) return undefined;
      const turns = stored["canceled_turns"];
      if (
        stored["thread"] !== record.thread ||
        stored["closed"] !== true ||
        !Array.isArray(turns) ||
        !turns.every((id): id is TurnId => typeof id === "string" && isTurnId(id))
      )
        throw new CorruptStateError(marker, "is not this thread's confirmed close");
      return cached<Closed>(
        { ...stored, thread: record.thread, closed: true, reason: "closed", canceled_turns: turns },
        finalize,
      );
    },
  };
};
