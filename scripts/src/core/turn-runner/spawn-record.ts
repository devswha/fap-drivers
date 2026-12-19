// A launcher records each runner it spawned; the runner waits for that record before any work,
// so the record never lands after the thread was seen idle.
import { existsSync } from "node:fs";
import { asNumber, readJson } from "../disk/files.ts";
import { identify, lockPath, spawnPath } from "../process/lock.ts";
import { watchPaths, type Watching } from "../disk/tail.ts";

/** Told to a runner whose launcher records its pid after the spawn (see spawnRecorded). */
export const AWAIT_SPAWN = "--await-spawn";

export const spawnWatch = (threadDir: string, rescan_ms?: number, watching?: Watching) =>
  watchPaths([threadDir], rescan_ms, watching);

export const spawnRecorded = async (
  threadDir: string,
  generation: number,
  changes = spawnWatch(threadDir),
): Promise<void> => {
  try {
    for (;;) {
      if (existsSync(spawnPath(threadDir, generation))) return;
      const claimed = await readJson(lockPath(threadDir, generation));
      const launcher = asNumber(claimed?.["launcher"]);
      // A dead or unreaped launcher never records the spawn.
      if (launcher === undefined || (await identify(launcher, undefined)) === "gone") return;
      await changes.next();
    }
  } finally {
    changes.close();
  }
};
