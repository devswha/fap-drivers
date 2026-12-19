import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { asNumber, asText, hasCode, readJson, writeJson } from "../disk/files.ts";
import { isLive, isSameProcess, readLock, type RunnerLock } from "../process/lock.ts";
import { watchPaths } from "../disk/tail.ts";

// A runner handed values may be the only process that can run a turn a send handed the same
// values to just before that runner let the thread go. So before it lets go it leaves a mark,
// and a runner that takes the thread meanwhile and lacks those values leaves such a turn queued
// for it instead of failing it by name; the marked runner waits for the thread to be let go and
// takes it again. The mark is written before the release, so whoever can take the thread next
// finds it; a runner that has died leaves no living mark, and its turns are failed by name.

const MARK = /^runner\.(\d+)\.waiter\.json$/;

const markPath = (threadDir: string, generation: number): string =>
  join(threadDir, `runner.${generation}.waiter.json`);

export const markWaiting = (threadDir: string, generation: number, lock: RunnerLock) =>
  writeJson(markPath(threadDir, generation), {
    ...(lock.pid === undefined ? {} : { pid: lock.pid }),
    ...(lock.started_at === undefined ? {} : { started_at: lock.started_at }),
  });

export const unmarkWaiting = (threadDir: string, generation: number) =>
  rm(markPath(threadDir, generation), { force: true });

/** Whether a runner other than the one of `generation` is alive and waiting to take the thread. */
export const someoneWaits = async (threadDir: string, generation: number): Promise<boolean> => {
  let names: string[];
  try {
    names = await readdir(threadDir);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
  for (const name of names) {
    const marked = MARK.exec(name)?.[1];
    if (marked === undefined || Number(marked) === generation) continue;
    const mark = await readJson(join(threadDir, name));
    const pid = asNumber(mark?.["pid"]);
    if (pid !== undefined && (await isSameProcess(pid, asText(mark?.["started_at"])))) return true;
    await rm(join(threadDir, name), { force: true });
  }
  return false;
};

/** Resolves once no runner holds the thread; watched, never polled. */
export const letGo = async (threadDir: string): Promise<void> => {
  const changes = watchPaths([threadDir]);
  try {
    while (await isLive(await readLock(threadDir))) await changes.next();
  } finally {
    changes.close();
  }
};
