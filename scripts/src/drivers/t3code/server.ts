import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../../driver-kit/contract.ts";
import { asNumber, asText, hasCode, isRecord } from "../../core/disk/files.ts";

// Where the running T3 Code server listens, found the way T3's own CLI finds it
// (apps/server/src/serverRuntimeState.ts, readLiveServerRuntimeState): the runtime record under
// `$T3CODE_HOME` (else `~/.t3`) in `userdata/`, believed only while its process is alive, since a
// killed server leaves its record behind and another process may own its port by now.

/** Answers whether a process lives; the real one sends signal 0, a test answers what it likes. */
export type Alive = (pid: number) => boolean;

export const processAlive: Alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasCode(error, "EPERM");
  }
};

export type Running = {
  readonly origin: string;
  readonly pid: number;
  /** The server's version as its record says; absent from records of old servers. */
  readonly version?: string;
};

/** The T3 Code home: `$T3CODE_HOME` when set to something, else `~/.t3`. */
export const t3Home = (env: Env, home: string): string => {
  const set = env["T3CODE_HOME"]?.trim();
  return set === undefined || set === "" ? join(home, ".t3") : set;
};

export const runtimeFile = (env: Env, home: string): string =>
  join(t3Home(env, home), "userdata", "server-runtime.json");

const readRecord = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT") || error instanceof SyntaxError) return undefined;
    throw error;
  }
};

/** The live server's origin, or undefined when none runs for this home. */
export const runningServer = (env: Env, home: string, alive: Alive): Running | undefined => {
  const record = readRecord(runtimeFile(env, home));
  if (!isRecord(record) || record["version"] !== 1) return undefined;
  const origin = asText(record["origin"]);
  const pid = asNumber(record["pid"]);
  if (origin === undefined || pid === undefined || !alive(pid)) return undefined;
  const version = asText(record["serverVersion"]);
  return { origin, pid, ...(version === undefined ? {} : { version }) };
};

/** The oldest T3 Code with the MCP tools and headless sign-in this driver uses. */
export const MIN_VERSION = "0.1.13";

const parts = (version: string): number[] =>
  version
    .replace(/^v/, "")
    .split(/[.-]/)
    .slice(0, 3)
    .map((part) => Number.parseInt(part, 10) || 0);

/** Whether `version` is at least MIN_VERSION; an unknown version is not believed old. */
export const recentEnough = (version: string | undefined): boolean => {
  if (version === undefined || version === "") return true;
  const have = parts(version);
  const need = parts(MIN_VERSION);
  for (let at = 0; at < need.length; at += 1) {
    const diff = (have[at] ?? 0) - (need[at] ?? 0);
    if (diff !== 0) return diff > 0;
  }
  return true;
};
