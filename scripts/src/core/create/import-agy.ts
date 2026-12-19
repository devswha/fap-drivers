import { existsSync, lstatSync, realpathSync } from "node:fs";
import { mkdir, rename, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { asText, hasCode, readJson } from "../disk/files.ts";
import { isThreadId } from "../primitives/ids.ts";
import { writeThread } from "./import-agy-replay.ts";
import {
  checkSettled,
  listed,
  readTurns,
  recordOf,
  Unmovable,
  type AgyLiveness,
} from "./import-agy-source.ts";
import { systemLiveness } from "../process/lock.ts";
import { Refusal } from "../primitives/result.ts";
import { loadRecords, threadPath, type ThreadRecord } from "../thread-store/store.ts";
import { checkNames } from "../thread-store/target.ts";

// Moves the threads of the retired omo-agy skill into this skill's store under the same ids, so
// a caller that kept an old thread id reads its transcript and continues the same agy
// conversation. The source is only read.

export type { AgyLiveness } from "./import-agy-source.ts";

export type ImportOptions = {
  readonly from: string;
  readonly to: string;
  readonly dry_run: boolean;
  /** The agy binary the imported threads run, as thread_create records it. */
  readonly binary?: string;
  readonly liveness?: AgyLiveness;
};

export type ImportOutcome =
  | {
      readonly kind: "imported" | "would_import";
      readonly thread: string;
      readonly name: string;
      readonly turns: number;
    }
  | { readonly kind: "already_imported"; readonly thread: string; readonly name: string }
  | {
      readonly kind: "refused" | "clash";
      readonly thread: string;
      readonly name?: string;
      readonly reason: string;
    };

export type ImportReport = {
  readonly outcomes: readonly ImportOutcome[];
  /** Threads of the source not in the target after this run (or after it, for a dry run). */
  readonly left: number;
};

const STAGING = "import-agy";

const overlap = (detail: string): Refusal =>
  new Refusal("invalid_arguments", detail, {
    next_action: "Import into a state folder outside the omo-agy folder.",
  });

// The real location of a path that may not exist yet: its nearest existing entry, resolved
// through links, and the rest of the path as given. A link that leads nowhere is refused, since
// writing through it would land wherever it is later made to point.
const located = (path: string): string => {
  const missing: string[] = [];
  let head = resolve(path);
  while (lstatSync(head, { throwIfNoEntry: false }) === undefined && dirname(head) !== head) {
    missing.unshift(basename(head));
    head = dirname(head);
  }
  if (!existsSync(head)) throw overlap(`${head} is a link that leads nowhere.`);
  return join(realpathSync(head), ...missing);
};

const within = (path: string, root: string): boolean => {
  const [first] = relative(root, path).split(sep);
  return first === "" || (first !== ".." && !isAbsolute(relative(root, path)));
};

const overlapping = (read: string, writes: readonly string[]): string | undefined =>
  writes.find((written) => within(read, written) || within(written, read));

// The source must stay as it is, so no folder the import writes into (the target, its threads,
// its staging) may lie inside a folder it reads, followed through links, nor hold one. The
// threads folder and each thread folder are checked where they resolve, since either may be a
// link of its own.
type Placed = ImportOptions & { readonly writes: readonly string[] };

const placed = (options: ImportOptions): Placed => {
  const from = located(options.from);
  const to = located(options.to);
  const writes = [to, located(join(to, "threads")), located(join(to, STAGING))];
  for (const read of [from, located(join(from, "threads"))]) {
    const written = overlapping(read, writes);
    if (written !== undefined) {
      throw overlap(`The import would write to ${written}, which overlaps the source ${read}.`);
    }
  }
  return { ...options, from, to, writes };
};

const importOne = async (
  options: Placed,
  dir: string,
  taken: ThreadRecord[],
): Promise<ImportOutcome> => {
  if (!existsSync(dir)) throw new Unmovable("its folder is a link that leads nowhere");
  if (overlapping(located(dir), options.writes) !== undefined) {
    throw new Unmovable("its folder resolves into a folder the import writes");
  }
  const record = await recordOf(dir, options.to, options.binary);
  const { thread, name } = record;
  const target = threadPath(options.to, record.thread);
  if (existsSync(target)) {
    const held = asText((await readJson(join(target, "thread.json")))?.["harness"]);
    if (held === "agy") return { kind: "already_imported", thread, name };
    return { kind: "clash", thread, name, reason: `the id belongs to a ${held} thread` };
  }
  const turns = await readTurns(dir);
  await checkSettled(dir, turns, options.liveness ?? systemLiveness);
  if (record.closed_at === undefined) {
    try {
      checkNames(taken, { name, ...(record.alias === undefined ? {} : { alias: record.alias }) });
    } catch (error) {
      if (error instanceof Refusal) return { kind: "clash", thread, name, reason: error.message };
      throw error;
    }
  }
  taken.push(record);
  if (options.dry_run) return { kind: "would_import", thread, name, turns: turns.length };
  const stage = join(options.to, STAGING, thread);
  await writeThread(dir, stage, record, turns);
  await mkdir(join(options.to, "threads"), { recursive: true });
  await rename(stage, target);
  return { kind: "imported", thread, name, turns: turns.length };
};

export const importAgy = async (given: ImportOptions): Promise<ImportReport> => {
  const options = placed(given);
  const root = join(options.from, "threads");
  const names = (await listed(root)).filter(isThreadId).sort();
  const taken = await loadRecords(options.to);
  const outcomes: ImportOutcome[] = [];
  for (const thread of names) {
    try {
      outcomes.push(await importOne(options, join(root, thread), taken));
    } catch (error) {
      if (!(error instanceof Unmovable)) throw error;
      const name = asText((await readJson(join(root, thread, "thread.json")))?.["name"]);
      outcomes.push({
        kind: "refused",
        thread,
        ...(name === undefined ? {} : { name }),
        reason: error.message,
      });
    }
  }
  if (!options.dry_run) {
    await rmdir(join(options.to, STAGING)).catch((error: unknown) => {
      if (!hasCode(error, "ENOENT") && !hasCode(error, "ENOTEMPTY")) throw error;
    });
  }
  const settled = new Set(["imported", "already_imported"]);
  return { outcomes, left: outcomes.filter((outcome) => !settled.has(outcome.kind)).length };
};
