import { checkOf } from "../env-secrets/env-check.ts";
import { now } from "../disk/files.ts";
import { type RunnerOptions } from "./lifetime.ts";
import { admitRunner, claimLock, requireOwnStart, type RunnerLock } from "../process/lock.ts";

export type Seat = { readonly generation: number; readonly lock: RunnerLock };

// The seated runner attests to what it received, not what the launcher intended to send.
export const seat = async (
  threadDir: string,
  options: RunnerOptions,
): Promise<Seat | undefined> => {
  const { generation } = options;
  const env = checkOf(options.handed ?? {});
  const started_at = await requireOwnStart();
  const mine: RunnerLock = {
    at: now(),
    pid: process.pid,
    started_at,
    ...(env === undefined ? {} : { env }),
  };
  if (generation !== undefined) {
    return (await admitRunner(threadDir, generation, mine))
      ? { generation, lock: mine }
      : undefined;
  }
  const claim = await claimLock(threadDir, mine);
  return claim.kind === "won" && (await admitRunner(threadDir, claim.generation, mine))
    ? { generation: claim.generation, lock: mine }
    : undefined;
};
