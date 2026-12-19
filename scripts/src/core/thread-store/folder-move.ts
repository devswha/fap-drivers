import { mkdir, readdir, rename, rmdir, symlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { hasCode } from "../disk/files.ts";
import {
  configPair,
  isLink,
  isRealFolder,
  stateFolder,
  statePair,
  type FolderPair,
} from "../env-secrets/folders.ts";
import { isLive, readLock, systemLiveness, type Liveness } from "../process/lock.ts";

// The first call of this skill on a machine moves the folders from their old names to the new
// ones and leaves each old path as a link to the new one, so an older skill or another tool that
// still reads it keeps working. When the new folder already exists (the get-started text makes
// ~/.config/fap-drivers/drivers), the old folder's entries move into it: a folder both hold has
// its entries moved one by one (a thread folder, named by its id, moves whole), a namesake stays
// where it is and is named once, and the old path becomes a link only once it is empty. The state
// folder moves only while none of its runners lives: a runner keeps its thread folder's path. A
// move that cannot happen now leaves everything where it is, says so once, and the call works on
// the old folder; a later call moves it. The config folder moves while a runner lives only when
// its old path ends up a link (see `merge`).

export type MoveDeps = {
  readonly liveness: Liveness;
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly symlink: (target: string, path: string) => Promise<void>;
  readonly say: (line: string) => void;
};

const SYSTEM: MoveDeps = {
  liveness: systemLiveness,
  rename,
  symlink,
  say: (line) => console.error(line),
};

const OUTCOMES = ["runner_live", "failed", "partial", "moved", "linked", "nothing"] as const;
export type Outcome = (typeof OUTCOMES)[number];
/** What the move did, and the state folder a call uses after it. */
export type Moved = { readonly outcome: Outcome; readonly state: string };

const entries = async (dir: string): Promise<string[]> => {
  try {
    return await readdir(dir);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
};

const runnerLives = async (stateDir: string, liveness: Liveness): Promise<boolean> => {
  for (const name of await entries(join(stateDir, "threads"))) {
    const dir = join(stateDir, "threads", name);
    if (await isLive(await readLock(dir, liveness), liveness)) return true;
  }
  return false;
};

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const taken = (path: string): boolean => existsSync(path) || isLink(path);

// SQLite keeps a database's journal beside it: the files of one database move together or stay.
const unitOf = (name: string): string => name.replace(/-(?:wal|shm|journal)$/, "");

type Plan = { readonly moves: (readonly [string, string])[]; readonly kept: string[] };

const planMerge = async ({ now, before }: FolderPair): Promise<Plan> => {
  const plan: Plan = { moves: [], kept: [] };
  const units = Map.groupBy(await entries(before), unitOf);
  for (const [unit, names] of units) {
    const both = isRealFolder(join(before, unit)) && isRealFolder(join(now, unit));
    if (names.length === 1 && both) {
      for (const child of await entries(join(before, unit))) {
        const to = join(now, unit, child);
        if (taken(to)) plan.kept.push(join(unit, child));
        else plan.moves.push([join(before, unit, child), to]);
      }
    } else if ([unit, ...names].some((name) => taken(join(now, name)))) plan.kept.push(...names);
    else for (const name of names) plan.moves.push([join(before, name), join(now, name)]);
  }
  return plan;
};

const removeIfEmpty = async (dir: string): Promise<boolean> => {
  if ((await entries(dir)).length > 0) return false;
  await rmdir(dir);
  return true;
};

const leaveLink = async (pair: FolderPair, deps: MoveDeps): Promise<void> => {
  try {
    await deps.symlink(pair.now, pair.before);
  } catch (error) {
    deps.say(
      `fap-drivers: ${pair.before} was moved to ${pair.now}, but no link was left at the old path (${message(error)}).`,
    );
  }
};

// `held`: a runner lives, and it may read config through the old path during a turn (runner.ts
// reads access.json and re-loads its driver). A merge that keeps a namesake would leave that path
// a folder without the rest, so it waits; one that empties it leaves a link, which still resolves.
const merge = async (pair: FolderPair, deps: MoveDeps, held: boolean): Promise<Outcome> => {
  const whole = !taken(pair.now);
  const plan: Plan = whole ? { moves: [[pair.before, pair.now]], kept: [] } : await planMerge(pair);
  if (held && plan.kept.length > 0) {
    deps.say(
      `fap-drivers: ${pair.before} is not merged into ${pair.now} while a runner lives: ${plan.kept.join(", ")} would stay behind without the rest. It is used where it is, and a later call merges it.`,
    );
    return "runner_live";
  }
  try {
    await mkdir(dirname(pair.now), { recursive: true });
    for (const [from, to] of plan.moves) await deps.rename(from, to);
  } catch (error) {
    deps.say(
      `fap-drivers: ${pair.before} could not be moved to ${pair.now} (${message(error)}); what is left is used where it is, and a later call moves it.`,
    );
    return "failed";
  }
  if (!whole) {
    for (const name of await entries(pair.before)) {
      if (isRealFolder(join(pair.before, name))) await removeIfEmpty(join(pair.before, name));
    }
    if (!(await removeIfEmpty(pair.before))) {
      deps.say(
        `fap-drivers: ${pair.before} keeps ${plan.kept.join(", ")}: ${pair.now} already has entries of those names, and neither is overwritten. The rest was moved; move or remove these by hand.`,
      );
      return "partial";
    }
  }
  await leaveLink(pair, deps);
  return "moved";
};

// A machine that never had the old folder gets its path as a link all the same: an older skill run
// beside this one would otherwise start a folder of its own there, which this one never reads.
const linkAhead = async (pair: FolderPair, deps: MoveDeps): Promise<Outcome> => {
  try {
    await mkdir(pair.now, { recursive: true });
    await deps.symlink(pair.now, pair.before);
  } catch (error) {
    deps.say(
      `fap-drivers: no link to ${pair.now} could be left at ${pair.before} (${message(error)}).`,
    );
    return "failed";
  }
  return "linked";
};

const settle = (pair: FolderPair, deps: MoveDeps, held = false): Promise<Outcome> | Outcome => {
  if (isRealFolder(pair.before)) return merge(pair, deps, held);
  if (!taken(pair.before)) return linkAhead(pair, deps);
  return "nothing";
};

const first = (outcomes: readonly Outcome[]): Outcome =>
  OUTCOMES.find((outcome) => outcomes.includes(outcome)) ?? "nothing";

/** Moves the state and config folders under `home` to their new names, once nothing holds them. */
export const moveFolders = async (home: string, deps: MoveDeps = SYSTEM): Promise<Moved> => {
  const state = statePair(home);
  const held = isRealFolder(state.before) && (await runnerLives(state.before, deps.liveness));
  const config = await settle(configPair(home), deps, held);
  if (held) {
    deps.say(
      `fap-drivers: ${state.before} is not moved while a runner of it lives; it is used where it is, and a later call moves it.`,
    );
    return { outcome: "runner_live", state: state.before };
  }
  const moved = await settle(state, deps);
  return { outcome: first([moved, config]), state: stateFolder(home) };
};

const once = new Map<string, Promise<Moved>>();

/** `moveFolders` for `home`, at most once per process. */
export const moveFoldersOnce = (home: string): Promise<Moved> => {
  const started = once.get(home) ?? moveFolders(home);
  once.set(home, started);
  return started;
};
