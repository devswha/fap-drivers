import { constants } from "node:os";
import type { Clock } from "../link/pipe.ts";
import { systemClock } from "../link/pipe.ts";
import type { Env } from "../driver/contract.ts";
import { signalGroup } from "./child.ts";

// The two outside things a check depends on, each behind a boundary a test replaces: the process
// it runs in and the clock its timeout and receipt time are read from.

export type CheckRun = {
  readonly command: string;
  readonly cwd: string;
  readonly env: Env;
  /** Aborts when the check ran past its timeout: the executor ends what it started. */
  readonly signal: AbortSignal;
};

export type CheckExit = {
  readonly exit_code: number;
  readonly stdout: string;
  readonly stderr: string;
};

/** Runs one check; throws when the command could not be started at all. */
export type CheckExec = (run: CheckRun) => Promise<CheckExit>;

export type CheckBoundary = { readonly exec: CheckExec; readonly clock: Clock };

// A process ended by a signal answers as a shell would: 128 plus the signal's number.
const exitOf = (code: number | null, signal: number | string | null): number => {
  if (code !== null) return code;
  if (typeof signal === "number") return 128 + signal;
  const number = signal === null ? undefined : Reflect.get(constants.signals, signal);
  return 128 + (typeof number === "number" ? number : 0);
};

/** The shipped executor: `/bin/sh -c` in its own process group, killed whole on abort. */
export const shellExec: CheckExec = async ({ command, cwd, env, signal }) => {
  const child = Bun.spawn(["/bin/sh", "-c", command], {
    cwd,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const kill = (): void => {
    signalGroup(child.pid, "SIGKILL");
  };
  if (signal.aborted) kill();
  else signal.addEventListener("abort", kill, { once: true });
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { exit_code: exitOf(child.exitCode, child.signalCode), stdout, stderr };
  } finally {
    signal.removeEventListener("abort", kill);
  }
};

export const systemChecks: CheckBoundary = { exec: shellExec, clock: systemClock };
