import { once } from "node:events";
import { createReadStream } from "node:fs";
import { basename, join } from "node:path";
import { until } from "../../src/conformance/waits.ts";
import { processStart } from "../../src/core/process/process-identity.ts";
import { safeSignal } from "./safe-signal.ts";

export type Zombie = {
  readonly pid: number;
  /** The start the process had while it ran, as a record taken then names it. */
  readonly started_at: string | undefined;
  readonly dispose: () => void;
};

// One `ps` column of a pid (Linux and macOS alike), or undefined once no such process exists.
const psColumn = async (pid: number, column: "stat" | "comm"): Promise<string | undefined> => {
  const ps = Bun.spawn(["ps", "-o", `${column}=`, "-p", String(pid)], {
    env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [text, code] = await Promise.all([new Response(ps.stdout).text(), ps.exited]);
  return code === 0 && text.trim() !== "" ? text.trim() : undefined;
};

export const isZombie = async (pid: number): Promise<boolean> =>
  (await psColumn(pid, "stat"))?.startsWith("Z") === true;

const WAIT_MS = 10_000;

// A real killed process its parent never reaps. The parent is a shell that starts the child in the
// background and then `exec`s `sleep`, which never waits on a child. The shell itself does reap a
// background child that exits while it is still the shell (dash and bash both do), so the child is
// killed only once the parent is seen to be `sleep` (sisyphuslabs/omo-harness-skill#197). The child holds a fifo open: its end of
// file is the event that it exited, and the pid is handed back only once `ps` reads it as a zombie.
// The parent outlives every test body (`sleep 600`) and holds the zombie until dispose().
// `beforeExec` is shell run between the child's start and the `exec`: its own test holds the shell
// there to show the child is never killed while the shell could still reap it.
export const makeZombie = async (dir: string, beforeExec = ":"): Promise<Zombie> => {
  const fifo = join(dir, `zombie-exit-${crypto.randomUUID()}`);
  Bun.spawnSync(["mkfifo", fifo]);
  const exit = createReadStream(fifo);
  const script = `sleep 600 > "$1" & echo $!; ${beforeExec}; exec sleep 600`;
  const parent = Bun.spawn(["sh", "-c", script, "sh", fifo], {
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
    const execed = async () => basename((await psColumn(parent.pid, "comm")) ?? "") === "sleep";
    if (!(await until(execed, [], WAIT_MS)))
      throw new Error(`zombie parent ${parent.pid} never became sleep`);
    const started_at = await processStart(pid);
    safeSignal(pid, "SIGKILL");
    await ended;
    // Its descriptors close just before it turns zombie: the state is awaited once, bounded.
    if (!(await until(() => isZombie(pid), [], WAIT_MS)))
      throw new Error(
        `${pid} did not stay an unreaped zombie (stat ${await psColumn(pid, "stat")})`,
      );
    return { pid, started_at, dispose };
  } catch (error) {
    dispose();
    throw error;
  }
};
