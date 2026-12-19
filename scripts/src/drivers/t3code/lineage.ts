import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Env } from "../../driver-kit/contract.ts";
import { asNumber, hasCode, isRecord } from "../../core/disk/files.ts";
import { Refusal } from "../../core/primitives/result.ts";

// The loop guard. A T3 thread this harness starts can run omo, which can call this harness again;
// the core's lineage (FAP_DRIVERS_THREAD) never reaches that omo, since T3 starts it from its own
// server, but T3 tells it its thread in T3CODE_THREAD_ID. So each launch records how many t3code
// hops lead to its T3 thread, keyed by that thread's id, and a create whose caller runs in a T3
// thread at the limit is refused. A T3 thread with no record (a person's own) counts as hop 0.
// The record lives in this machine's state folder, so only chains that share it are counted.

export const LINEAGE_LIMIT = 3;
export const T3_THREAD_ENV = "T3CODE_THREAD_ID";

export type Lineage = { readonly hops: number; readonly parent?: string };

const fileOf = (stateDir: string, t3Thread: string): string =>
  join(
    stateDir,
    "t3code",
    "lineage",
    `${new Bun.CryptoHasher("sha256").update(t3Thread).digest("hex")}.json`,
  );

/** The T3 thread the caller runs in, as T3 tells its agents. */
export const callingThread = (env: Env): string | undefined => {
  const value = env[T3_THREAD_ENV]?.trim();
  return value === undefined || value === "" ? undefined : value;
};

/** How many t3code hops lead to `t3Thread`: 0 for a thread this harness did not start. */
export const hopsOf = (stateDir: string, t3Thread: string | undefined): number => {
  if (t3Thread === undefined) return 0;
  try {
    const json: unknown = JSON.parse(readFileSync(fileOf(stateDir, t3Thread), "utf8"));
    return isRecord(json) ? (asNumber(json["hops"]) ?? 0) : 0;
  } catch (error) {
    if (hasCode(error, "ENOENT") || error instanceof SyntaxError) return 0;
    throw error;
  }
};

/** Written with the launch: the new T3 thread is one hop past the thread its runner was sent from. */
export const recordLaunch = (stateDir: string, launched: string, env: Env): Lineage => {
  const parent = callingThread(env);
  const lineage: Lineage = {
    hops: hopsOf(stateDir, parent) + 1,
    ...(parent === undefined ? {} : { parent }),
  };
  mkdirSync(join(stateDir, "t3code", "lineage"), { recursive: true, mode: 0o700 });
  writeFileSync(fileOf(stateDir, launched), JSON.stringify(lineage), { mode: 0o600 });
  return lineage;
};

export const forgetLaunch = (stateDir: string, launched: string): void => {
  rmSync(fileOf(stateDir, launched), { force: true });
};

/** Refuses a create from a T3 thread already LINEAGE_LIMIT t3code hops deep. */
export const requireDepth = (stateDir: string, env: Env): void => {
  const hops = hopsOf(stateDir, callingThread(env));
  if (hops < LINEAGE_LIMIT) return;
  throw new Refusal(
    "unsupported",
    `This call runs in a T3 Code thread ${hops} t3code hops deep; the limit is ${LINEAGE_LIMIT}.`,
    {
      next_action:
        "The chain of T3 Code threads this harness started is at its limit: answer from this thread, or start the work from outside T3 Code.",
      details: { harness: "t3code", reason: "lineage_too_deep", hops, limit: LINEAGE_LIMIT },
    },
  );
};
