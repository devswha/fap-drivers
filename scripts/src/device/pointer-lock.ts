import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { identify, processStart } from "../core/lock.ts";
import { hasCode } from "../core/files.ts";
import { watchPaths } from "../core/tail.ts";

// Every change of a pointer record, and its removal, holds this lock: an answer that started
// before a close can then never write the record back once the close removed it. A lock whose
// holder died is taken over. A link record's update takes one the same way (link/record.ts).
// The locks live in a folder of their own: a watch on the pointer folder (`watch --all`) sees a
// pointer change, never a lock taken or given back.
// This process's start time, looked up once: every lock it takes names it.
let started: Promise<string | undefined> | undefined;
const ownStart = (): Promise<string | undefined> => (started ??= processStart(process.pid));

const locksDir = (stateDir: string): string => join(stateDir, "remotes", "locks");

export const takePointerLock = async (stateDir: string, id: string) => {
  await mkdir(locksDir(stateDir), { recursive: true });
  return takeLock(locksDir(stateDir), id);
};

/** Takes the lock `id` in the existing folder `locks`, once its holder gives it back or died. */
export const takeLock = async (locks: string, id: string) => {
  const lock = join(locks, id);
  const changes = watchPaths([locks], 50);
  try {
    for (;;) {
      try {
        await mkdir(lock);
        break;
      } catch (error) {
        if (!hasCode(error, "EEXIST")) throw error;
      }
      // The holder is named by pid and start time, so a pid used again by another process never
      // keeps a lock its first owner left behind; a lock from before start times names a pid only.
      const [pid = "", started_at] = (
        await readFile(join(lock, "pid"), "utf8").catch(() => "")
      ).split("\n");
      const holder = Number(pid);
      const gone =
        holder > 0 &&
        (await identify(holder, started_at === "" ? undefined : started_at)) === "gone";
      if (gone) await rm(lock, { recursive: true, force: true });
      else await changes.next();
    }
  } finally {
    changes.close();
  }
  await writeFile(join(lock, "pid"), [String(process.pid), (await ownStart()) ?? ""].join("\n"));
  return () => rm(lock, { recursive: true, force: true });
};

export const withPointerLock = async <T>(stateDir: string, id: string, run: () => Promise<T>) => {
  const release = await takePointerLock(stateDir, id);
  try {
    return await run();
  } finally {
    await release();
  }
};

// A refresh changes an existing record only, so it creates no folder above its lock: with the
// pointers' folder gone there is nothing to change, and nothing is brought back.
export const withExistingLock = async (stateDir: string, id: string, run: () => Promise<void>) => {
  try {
    await mkdir(locksDir(stateDir));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return;
    if (!hasCode(error, "EEXIST")) throw error;
  }
  const release = await takeLock(locksDir(stateDir), id);
  try {
    await run();
  } finally {
    await release();
  }
};
