// Starting a runner as a herdr-core terminal, the handed values going to it over a private pipe.
import { constants } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { capture } from "../../device/reach.ts";
import { handedSecretNames, type Settings } from "../env-secrets/env.ts";
import { handedPayload } from "../redaction/secret-parts.ts";
import { hcTerminalRun } from "../fleet/hc-client.ts";
import { existingHcSocket } from "../fleet/hc-socket.ts";
import { Refusal } from "../primitives/result.ts";
import { HANDOVER_MS } from "./handover.ts";

// herdr-core ends everything a remote command started when the command returns, a detached
// child included. A call that arrived that way therefore starts the runner as a terminal of its
// own, which herdr-core keeps until the runner exits. The runner is started only once the call
// stored its turn, which a later start runs, so a start that failed leaves the call's delivery
// unknown, never refused.
export const startInTerminal = async (
  settings: Settings,
  argv: readonly string[],
  discardStderr = false,
): Promise<void> => {
  const name = `harness-${basename(argv[2] ?? "").slice(-12)}`;
  const command = discardStderr ? ["sh", "-c", 'exec "$@" 2>/dev/null', "sh", ...argv] : argv;
  const socket = existingHcSocket(settings.env, settings.home);
  if (socket !== undefined) {
    try {
      await hcTerminalRun(socket, {
        name,
        argv: command,
        cwd: process.cwd(),
        rm: true,
        no_notify: true,
        no_parent: true,
        wait: false,
      });
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Refusal("device_unavailable", "herdr-core did not start the runner.", {
        details: { output: message.trim().slice(-300) },
      });
    }
  }
  const flags = ["--bg", "--rm", "--no-notify", "--no-parent", "--name", name];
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
export const startHanded = async (
  settings: Settings,
  argv: readonly string[],
  handed: Readonly<Record<string, string>>,
): Promise<void> => {
  const dir = await mkdtemp(join(settings.env["TMPDIR"] ?? tmpdir(), "fap-drivers-env-"));
  const fifo = join(dir, "env");
  try {
    const made = await capture(settings, ["mkfifo", "-m", "600", fifo]);
    if (made.exit_code !== 0) throw new Error("Could not create the environment pipe.");
    await startInTerminal(settings, [...argv, "--env-fifo", fifo], true);
    await writeFifo(fifo, handedPayload(handed, handedSecretNames(settings)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};
