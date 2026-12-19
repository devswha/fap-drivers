import type { Settings } from "./env.ts";
import { waitForFile } from "./files.ts";
import { observeWork } from "./launch.ts";
import { RESCAN_MS } from "./tail.ts";
import { turnFiles } from "./turns.ts";
import { isOpen } from "./views.ts";

// A wait for a thread's open turns (and its unsettled steer) to end, through observeWork, so a
// thread with owed work and no runner gets one while it is waited on.
export const waitUntilQuiet = async (
  settings: Settings,
  threadDir: string,
  ms: number,
): Promise<boolean> => {
  const deadline = Date.now() + ms;
  for (;;) {
    const { states, steer } = await observeWork(settings, threadDir);
    const last = states.findLast(isOpen);
    const file =
      last === undefined
        ? steer && turnFiles(threadDir, steer.slot).receipt
        : turnFiles(threadDir, last.request.turn_id).result;
    if (file === undefined) return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await waitForFile(file, Math.min(left, RESCAN_MS));
  }
};

export const waitForTurns = async (
  settings: Settings,
  threadDir: string,
  ms: number,
): Promise<{ waited_ms: number; ended: boolean }> => {
  const started = Date.now();
  const ended = await waitUntilQuiet(settings, threadDir, ms);
  return { waited_ms: Date.now() - started, ended };
};
