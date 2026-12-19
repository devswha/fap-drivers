import { join } from "node:path";

import { deliveryUnknown } from "../../device/omo-outcome.ts";
import {
  bunBinary,
  childEnv,
  handedEnv,
  handedSecretNames,
  refuseEnv,
  type Settings,
} from "../env-secrets/env.ts";
import { handedPayload } from "../redaction/secret-parts.ts";
import { checkOf } from "../env-secrets/env-check.ts";
import { now } from "../disk/files.ts";

import type { TurnId } from "../primitives/ids.ts";
import {
  claimLock,
  isLive,
  readLock,
  recordSpawn,
  releaseLock,
  type RunnerLock,
} from "../process/lock.ts";
import { watchPaths } from "../disk/tail.ts";
import { Refusal } from "../primitives/result.ts";

import { withdrawSlot } from "../thread-store/slots.ts";
import { handedOver, heldOver } from "./handover.ts";

import { hostSetting } from "../primitives/host-names.ts";
import { AWAIT_SPAWN } from "./spawn-record.ts";
import { startInTerminal, startHanded } from "./runner-terminal.ts";

const RUNNER = join(import.meta.dir, "runner.ts");

const releaseFailure = async (
  threadDir: string,
  generation: number,
  lock: RunnerLock,
): Promise<string | undefined> => {
  try {
    await releaseLock(threadDir, generation, lock);
    return undefined;
  } catch (error) {
    return String(error);
  }
};

// A start that failed after the call stored its turn leaves that turn for a later start: the
// call's delivery is unknown, never refused.
const failedStart = (error: unknown, release?: string): Refusal => {
  const failed = error instanceof Refusal ? error.body : undefined;
  return deliveryUnknown(
    new Refusal("device_unavailable", failed?.message ?? String(error), {
      details: { ...failed?.details, ...(release === undefined ? {} : { release }) },
    }),
  );
};

const claimLaunch = async (threadDir: string, check: RunnerLock["env"]) => {
  const changes = watchPaths([threadDir]);
  try {
    for (;;) {
      const lock: RunnerLock = { at: now(), launcher: process.pid, ...(check && { env: check }) };
      const claim = await claimLock(threadDir, lock);
      if (claim.kind === "won") return { generation: claim.generation, lock };
      const current = await readLock(threadDir);
      if (!(await isLive(current))) continue;
      if (current?.pid !== undefined) return undefined;
      await changes.next();
    }
  } finally {
    changes.close();
  }
};

const refusedEnv = (handed: Readonly<Record<string, string>>) =>
  refuseEnv(
    "env_not_applied",
    Object.keys(handed).sort(),
    "The runner could not take the handed environment",
    "Retry after checking the runner and its temporary folder.",
  );

// Detached and unreferenced: the runner leads its own session, so it outlives the eval cell, the
// call and the agent session that started it. The launcher claims the next lock generation and
// hands it over, so exactly one runner is started however many senders race.
// `published` is the slot this call itself just published: one no runner could be started for is
// withdrawn. A runner restarted for a slot an earlier call was answered for never removes it; the
// next retry starts one again. Any other failure leaves the stored turn for a later start: the
// call's delivery is unknown (failedStart), and a lock that cannot be released is said.
export const ensureRunner = async (
  settings: Settings,
  threadDir: string,
  published?: TurnId,
  accepted = false,
  inProcess = false,
): Promise<void> => {
  const handed = handedEnv(settings);
  // The lock holds salted hashes of the handed values (never the values), which the runner keeps.
  const check = checkOf(handed);
  const claim = await claimLaunch(threadDir, check).catch((error: unknown) => {
    throw failedStart(error);
  });
  if (claim === undefined) {
    // A runner holds the thread. It looks at the queue again after its release, so a caller that
    // hands nothing is served by it; one that hands values waits to see them taken, and starts
    // one itself once the thread is let go (a call of its own, which answers for itself).
    if (check === undefined) return;
    const held = await heldOver(threadDir, handed, published).catch(async () => {
      if (published !== undefined && !accepted) await withdrawSlot(threadDir, published);
      throw refusedEnv(handed);
    });
    if (held !== "taken") await ensureRunner(settings, threadDir, published, accepted, inProcess);
    return;
  }
  // Values that were handed and never taken: this call's own slot goes, and it is refused by
  // name. Without values the stored turn stays for a later start.
  const failed = async (error: unknown): Promise<Refusal> => {
    let release: string | undefined;
    try {
      if (check !== undefined && published !== undefined && !accepted)
        await withdrawSlot(threadDir, published);
    } finally {
      if ((await readLock(threadDir))?.pid === undefined)
        release = await releaseFailure(threadDir, claim.generation, claim.lock);
    }
    return check !== undefined && error instanceof Error
      ? refusedEnv(handed)
      : failedStart(error, release);
  };
  let pid: number | undefined;
  let ended: Promise<unknown> = new Promise(() => undefined);
  try {
    // A borrowed terminal's writer lives in the owner application. Use the
    // same queue, runner lock, interrupt watcher and turn journal there.
    if (inProcess) {
      const { runThread } = await import("./runner.ts");
      await recordSpawn(threadDir, claim.generation, process.pid);
      void runThread(threadDir, { generation: claim.generation, env: settings.env }).catch(() =>
        releaseFailure(threadDir, claim.generation, claim.lock),
      );
      return;
    }
    // Every runner a launcher starts waits for that launcher's spawn record (spawnRecorded), after
    // it has read what was handed to it.
    const argv = [bunBinary(), RUNNER, threadDir, String(claim.generation), AWAIT_SPAWN];
    if (hostSetting(settings.env, "FAP_DRIVERS_VIA") === "hc") {
      if (check === undefined) {
        await startInTerminal(settings, argv);
      } else {
        await startHanded(settings, argv, handed);
      }
    } else {
      const runner = Bun.spawn(check === undefined ? argv : [...argv, "--env-stdin"], {
        env: childEnv(settings.env),
        stdin: check === undefined ? "ignore" : "pipe",
        stdout: "ignore",
        stderr: check === undefined ? Bun.file(join(threadDir, "runner.log")) : "ignore",
        detached: true,
      });
      runner.unref();
      pid = runner.pid;
      ended = runner.exited;
      // Written and flushed into the pipe before this call returns: a launcher that exits right
      // after (a device's one-shot call) would otherwise take an unwritten handover with it, as a
      // Blob stdin does where the parent writes it from its own loop (macOS). Never on disk.
      if (check !== undefined && typeof runner.stdin === "object") {
        await runner.stdin.write(handedPayload(handed, handedSecretNames(settings)));
        await runner.stdin.end();
      }
    }
  } catch (error) {
    throw await failed(error);
  }
  // A terminal's runner pid is not known here: recorded without one, so the grace decides.
  await recordSpawn(threadDir, claim.generation, pid);
  // Its seat is what says the runner took the env; it is written only after the record above. A
  // terminal's runner is not this process's child, so only its seat can say so.
  if (check !== undefined)
    await handedOver(threadDir, { generation: claim.generation, published }, handed, ended).catch(
      async (error: unknown) => {
        throw await failed(error);
      },
    );
};
