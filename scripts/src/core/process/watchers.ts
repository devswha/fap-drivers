import { mkdir, readdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  asText,
  CorruptStateError,
  hasCode,
  isRecord,
  now,
  readJson,
  writeJson,
} from "../disk/files.ts";
import { identify, processLiveness, processStart, type Liveness } from "./process-identity.ts";
import { asWriter } from "./writers.ts";

// A live follower of a thread's events (cli.ts watch, watch --all, an SDK events stream) holds one
// marker naming its process: pid and start, so a pid that died or was reused is never counted.
// Markers live in the state folder's `watchers/<thread>/`, never in the thread's own folder: a
// reader writes nothing of a thread (one that saw it idle leaves its folder as it was), and a
// marker that comes and goes wakes none of the thread's followers. Each is made and removed inside
// the writer lease of its own folder (core/process/writers.ts). The marker goes when the follower ends,
// and on a stop signal the CLI drops every marker before it exits; a killed follower leaves a
// marker (or, killed while writing it, the marker's draft) that the next count finds gone and
// removes. Every file there starts with the pid of the process that wrote it.
export const watchersDir = (threadDir: string): string =>
  join(dirname(dirname(threadDir)), "watchers", basename(threadDir));

const held = new Map<string, () => Promise<void>>();
let start: Promise<string | undefined> | undefined;

const unmark = (threadDir: string, path: string) =>
  asWriter(watchersDir(threadDir), () => rm(path, { force: true }));

// A marker is in `held` from before it is written until its removal is done, so a process that
// lets go of its markers on the way out waits for one still being written and then removes it.
// Its creation answers whether the marker exists: a state folder this process cannot write
// (read-only, full) is still followed, unmarked, and the fleet then counts one watcher fewer.
const create = async (threadDir: string, path: string): Promise<boolean> => {
  start ??= processStart(process.pid);
  const started = await start;
  const marker = { pid: process.pid, at: now(), ...(started === undefined ? {} : { started }) };
  try {
    await asWriter(watchersDir(threadDir), async () => {
      await mkdir(watchersDir(threadDir), { recursive: true });
      await writeJson(path, marker);
    });
    return true;
  } catch (error) {
    if (isRecord(error) && typeof error["code"] === "string") return false;
    throw error;
  }
};

/** Marks this process as following `threadDir`; the answer lets go of the marker (once). */
export const holdWatch = async (threadDir: string): Promise<() => Promise<void>> => {
  const path = join(watchersDir(threadDir), `${process.pid}-${Bun.randomUUIDv7()}.json`);
  const made = create(threadDir, path);
  let removal: Promise<void> | undefined;
  const release = (): Promise<void> =>
    (removal ??= made
      .then(
        (exists) => (exists ? unmark(threadDir, path) : undefined),
        () => undefined,
      )
      .finally(() => {
        held.delete(path);
      }));
  held.set(path, release);
  let exists: boolean;
  try {
    exists = await made;
  } catch (error) {
    held.delete(path);
    throw error;
  }
  if (exists) return release;
  held.delete(path);
  return () => Promise.resolve();
};

/** Lets go of every marker this process holds, for a process about to exit. */
export const releaseWatches = async (): Promise<void> => {
  await Promise.all([...held.values()].map((release) => release()));
};

const PID = /^(\d+)-/;

// The start a marker recorded, or undefined when it holds none it can be read for.
const startOf = async (path: string): Promise<string | undefined> => {
  if (!path.endsWith(".json")) return undefined;
  try {
    return asText((await readJson(path))?.["started"]);
  } catch (error) {
    if (error instanceof CorruptStateError) return undefined;
    throw error;
  }
};

/** How many live processes follow `threadDir`; files of dead ones are removed on the way. */
export const liveWatchers = async (
  threadDir: string,
  liveness: Liveness = processLiveness,
): Promise<number> => {
  let names: string[];
  try {
    names = await readdir(watchersDir(threadDir));
  } catch (error) {
    if (hasCode(error, "ENOENT") || hasCode(error, "ENOTDIR")) return 0;
    throw error;
  }
  let live = 0;
  for (const name of names) {
    const pid = Number(PID.exec(name)?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const path = join(watchersDir(threadDir), name);
    // An identity that cannot be read keeps its file, as an unreadable writer keeps its lease;
    // only a whole marker counts, so a draft is never a watcher.
    const identity = await identify(pid, await startOf(path), liveness);
    if (identity === "gone") await unmark(threadDir, path);
    else if (name.endsWith(".json")) live += 1;
  }
  return live;
};
