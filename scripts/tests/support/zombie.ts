import { once } from "node:events";
import { createReadStream } from "node:fs";
import { join } from "node:path";
import { gone, until } from "../../src/conformance/waits.ts";
import { processStart } from "../../src/core/process-identity.ts";
import { safeSignal } from "./safe-signal.ts";

export type Zombie = {
  readonly pid: number;
  /** The start the process had while it ran, as a record taken then names it. */
  readonly started_at: string | undefined;
  readonly dispose: () => void;
};

// A real killed process its parent never reaps: `exec sleep` replaces the shell that started it,
// so it stays a zombie (or, where a subreaper reaps it, it is gone). The child holds a fifo open:
// its end of file is the event that it exited, so nothing is polled for until then.
export const makeZombie = async (dir: string): Promise<Zombie> => {
  const fifo = join(dir, `zombie-exit-${crypto.randomUUID()}`);
  Bun.spawnSync(["mkfifo", fifo]);
  const exit = createReadStream(fifo);
  const parent = Bun.spawn(["sh", "-c", 'sleep 600 > "$1" & echo $!; exec sleep 600', "sh", fifo], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const dispose = () => {
    parent.kill("SIGKILL");
    exit.destroy();
  };
  try {
    await once(exit, "open");
    const ended = once(exit, "end");
    exit.resume();
    const reader = parent.stdout.getReader();
    const message = await reader.read();
    reader.releaseLock();
    if (message.done) throw new Error("zombie parent exited without a PID");
    const pid = Number(new TextDecoder().decode(message.value).trim());
    const started_at = await processStart(pid);
    safeSignal(pid, "SIGKILL");
    await ended;
    // Its descriptors close just before it turns zombie: the exit is confirmed once, bounded.
    if (!(await until(() => gone(pid), [], 10_000))) throw new Error(`${pid} never exited`);
    return { pid, started_at, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
};
