import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { hasCode } from "../../src/core/disk/files.ts";

// The core starts a turn runner with the `bun` it finds on PATH. A gate is a `bun` ahead of the
// real one that holds the first runner it is asked to start, before that runner runs a line of
// its own, until the test opens it; every other invocation passes straight through. The held
// process is the runner's own pid (the wrapper execs bun), so the core sees its runner alive.
export type BunGate = {
  /** The PATH a call must run with for its runner to be held. */
  readonly path: (rest: string) => string;
  /** Appears once the runner is held. */
  readonly reached: string;
  /** Lets the held runner go on; a no-op when none is held. */
  readonly open: () => void;
};

export const armBunGate = (base: string): BunGate => {
  const dir = join(base, "bun-gate");
  mkdirSync(dir, { recursive: true });
  const go = join(dir, "go");
  const latched = join(dir, "released");
  const reached = join(dir, "reached");
  Bun.spawnSync(["mkfifo", go]);
  // The held wrapper holds the fifo's read end (read-write, which never blocks) before it says it
  // is held, and looks at the latch only after that: a release is either latched before that look
  // or written into a fifo whose reader is already there, so it is never lost.
  const hold = [
    `exec 3<>"${go}"`,
    `: > "${reached}"`,
    `[ -e "${latched}" ] || read -r _ <&3`,
    "exec 3<&-",
  ].join("; ");
  const script = [
    "#!/bin/sh",
    // A preload an auditing process adds comes before the script: match the script anywhere.
    'case "$*" in',
    `  *runner.ts*) if mkdir "${join(dir, "taken")}" 2>/dev/null; then ${hold}; fi ;;`,
    "esac",
    `exec "${process.execPath}" "$@"`,
  ].join("\n");
  writeFileSync(join(dir, "bun"), `${script}\n`);
  chmodSync(join(dir, "bun"), 0o755);
  return {
    path: (rest) => `${dir}:${rest}`,
    reached,
    open: () => {
      writeFileSync(latched, "");
      // Non-blocking: with no reader the latch alone releases a wrapper that has yet to look.
      let fd: number;
      try {
        fd = openSync(go, constants.O_WRONLY | constants.O_NONBLOCK);
      } catch (error) {
        if (hasCode(error, "ENXIO")) return;
        throw error;
      }
      try {
        writeSync(fd, "go\n");
      } finally {
        closeSync(fd);
      }
    },
  };
};
