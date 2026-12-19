import { constants } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { capture } from "../device/reach.ts";
import { deliveryUnknown } from "../device/omo-outcome.ts";
import { bunBinary, childEnv, handedEnv, refuseEnv, type Settings } from "./env.ts";
import { checkOf } from "./env-check.ts";
import { now } from "./files.ts";
import type { TurnId } from "./ids.ts";
import { claimLock, isLive, readLock, releaseLock, type RunnerLock } from "./lock.ts";
import { Refusal } from "./result.ts";
import { withdrawSlot } from "./slots.ts";
import { watchPaths } from "./tail.ts";
import { HANDOVER_MS, handedOver, heldOver } from "./handover.ts";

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

// herdr-core ends everything a remote command started when the command returns, a detached
// child included. A call that arrived that way therefore starts the runner as a terminal of its
// own, which herdr-core keeps until the runner exits. The runner is started only once the call
// stored its turn, which a later start runs, so a start that failed leaves the call's delivery
// unknown, never refused.
const startInTerminal = async (
  settings: Settings,
  argv: readonly string[],
  discardStderr = false,
): Promise<void> => {
  const name = `harness-${basename(argv[2] ?? "").slice(-12)}`;
  const flags = ["--bg", "--rm", "--no-notify", "--no-parent", "--name", name];
  const command = discardStderr ? ["sh", "-c", 'exec "$@" 2>/dev/null', "sh", ...argv] : argv;
  const started = await capture(settings, ["hc", "run", ...flags, "--", ...command]);
  if (started.exit_code === 0) return;
  throw new Refusal("device_unavailable", "herdr-core did not start the runner.", {
    details: { output: `${started.stdout}${started.stderr}`.trim().slice(-300) },
  });
};

// The writer's open waits for the runner to open the other end. A runner that never does is
// given up on: opening the reading end here lets the waiting open return, and nothing was sent.
const writeFifo = async (fifo: string, text: string): Promise<void> => {
  const writing = (async () => {
    const handle = await open(fifo, "w");
    try {
      await handle.writeFile(text);
    } finally {
      await handle.close();
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), HANDOVER_MS);
  });
  const first = await Promise.race([writing.then(() => "sent" as const), late]);
  clearTimeout(timer);
  if (first === "sent") return;
  const reader = await open(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
  await reader.close();
  await writing.catch(() => undefined);
  throw new Error("The runner did not open its environment pipe.");
};

// herdr-core starts a terminal with its own environment, not this process's, so what the caller
// handed over (handedEnv) goes to the runner through a pipe in a private folder, which the runner
// reads once at start. It is never on a command line, in a file, in a log or in a helper's
// environment. A runner that never took it runs nothing, so what it was started for is withdrawn.
const startHanded = async (
  settings: Settings,
  argv: readonly string[],
  handed: Readonly<Record<string, string>>,
): Promise<void> => {
  const dir = await mkdtemp(join(settings.env["TMPDIR"] ?? tmpdir(), "omo-harness-env-"));
  const fifo = join(dir, "env");
  try {
    const made = await capture(settings, ["mkfifo", "-m", "600", fifo]);
    if (made.exit_code !== 0) throw new Error("Could not create the environment pipe.");
    await startInTerminal(settings, [...argv, "--env-fifo", fifo], true);
    await writeFifo(fifo, JSON.stringify(handed));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
    if (held === "taken") return;
    return ensureRunner(settings, threadDir, published, accepted);
  }
  try {
    const argv = [bunBinary(), RUNNER, threadDir, String(claim.generation)];
    if (settings.env["OMO_HARNESS_VIA"] === "hc") {
      if (check === undefined) {
        await startInTerminal(settings, argv);
      } else {
        await startHanded(settings, argv, handed);
      }
      // A terminal's runner is not this process's child: only its seat says it took the env.
      if (check !== undefined) {
        await handedOver(
          threadDir,
          { generation: claim.generation, published },
          handed,
          new Promise(() => undefined),
        );
      }
      return;
    }
    const runner = Bun.spawn(check === undefined ? argv : [...argv, "--env-stdin"], {
      env: childEnv(settings.env),
      stdin: check === undefined ? "ignore" : "pipe",
      stdout: "ignore",
      stderr: check === undefined ? Bun.file(join(threadDir, "runner.log")) : "ignore",
      detached: true,
    });
    runner.unref();
    // Written and flushed into the pipe before this call returns: a launcher that exits right
    // after (a device's one-shot call) would otherwise take an unwritten handover with it, as a
    // Blob stdin does where the parent writes it from its own loop (macOS). Never on disk.
    if (check !== undefined && typeof runner.stdin === "object") {
      await runner.stdin.write(JSON.stringify(handed));
      await runner.stdin.end();
      await handedOver(
        threadDir,
        { generation: claim.generation, published },
        handed,
        runner.exited,
      );
    }
  } catch (error) {
    let release: string | undefined;
    try {
      // Values that were handed and never taken: this call's own slot goes, and it is refused by
      // name. Without values the stored turn stays for a later start.
      if (check !== undefined && published !== undefined && !accepted)
        await withdrawSlot(threadDir, published);
    } finally {
      if ((await readLock(threadDir))?.pid === undefined)
        release = await releaseFailure(threadDir, claim.generation, claim.lock);
    }
    if (check !== undefined && error instanceof Error) throw refusedEnv(handed);
    throw failedStart(error, release);
  }
};
