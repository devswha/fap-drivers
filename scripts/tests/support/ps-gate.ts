import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The core reads a process's start time with `ps`, from the PATH of the process asking. A gate is
// a `ps` that answers like the real one but, once armed, holds the first call about one pid
// until the test opens it, so a test can change the world between two steps of one core call.
export type PsGate = {
  /** Appears when the held call has its answer and waits. */
  readonly observed: string;
  readonly open: () => void;
  readonly close: () => void;
};

/** Leaves this process no `ps` to start, as on a machine without one; answers the undo. */
export const hidePs = (base: string): (() => void) => {
  const dir = join(base, "no-ps");
  mkdirSync(dir, { recursive: true });
  const saved = process.env["PATH"];
  process.env["PATH"] = dir;
  return () => {
    process.env["PATH"] = saved;
  };
};

export const armPsGate = (base: string, pid: number): PsGate => {
  const dir = join(base, "ps-gate");
  mkdirSync(dir, { recursive: true });
  const go = join(dir, "go");
  const observed = join(dir, "observed");
  Bun.spawnSync(["mkfifo", go]);
  writeFileSync(join(dir, "armed"), "");
  const script = [
    "#!/bin/sh",
    'for real in /bin/ps /usr/bin/ps; do [ -x "$real" ] && break; done',
    'out="$("$real" "$@")"; rc=$?',
    `if [ "$4" = "${pid}" ] && mv "${join(dir, "armed")}" "${join(dir, "taken")}" 2>/dev/null; then`,
    `  : > "${observed}"; cat "${go}" > /dev/null`,
    "fi",
    '[ -n "$out" ] && printf "%s\\n" "$out"',
    "exit $rc",
  ].join("\n");
  writeFileSync(join(dir, "ps"), `${script}\n`);
  chmodSync(join(dir, "ps"), 0o755);
  const saved = process.env["PATH"];
  process.env["PATH"] = `${dir}:${saved ?? "/bin:/usr/bin"}`;
  return {
    observed,
    open: () => {
      writeFileSync(go, "go\n");
    },
    close: () => {
      process.env["PATH"] = saved;
    },
  };
};
