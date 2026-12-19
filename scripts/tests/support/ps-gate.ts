import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { processStart } from "../../src/core/process/process-identity.ts";

// The core reads a process's start time with `ps`, from the PATH of the process asking. A gate is
// a `ps` that answers like the real one but, once armed, holds the first call about one pid
// until the test opens it, so a test can change the world between two steps of one core call.
// Where the kernel's process table answers instead (Linux), these helpers name a folder without
// one (FAP_DRIVERS_PROC), so the core asks `ps` as it does on a machine without procfs.
export type PsGate = {
  /** Appears when the held call has its answer and waits. */
  readonly observed: string;
  readonly open: () => void;
  readonly close: () => void;
};

/** The env entry that sends a process's identity lookups to `ps`. */
export const noProcfs = (base: string): Record<string, string> => {
  const dir = join(base, "no-procfs");
  mkdirSync(dir, { recursive: true });
  return { FAP_DRIVERS_PROC: dir };
};

const setEnv = (entries: Record<string, string>): (() => void) => {
  const saved = Object.keys(entries).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, entries);
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
};

/** A start recorded through `ps`, so every later lookup of it goes through `ps` too. */
export const startByPs = async (base: string, pid: number): Promise<string | undefined> => {
  const restore = setEnv(noProcfs(base));
  try {
    return await processStart(pid);
  } finally {
    restore();
  }
};

/** Leaves this process no `ps` to start, as on a machine without one; answers the undo. */
export const hidePs = (base: string): (() => void) => {
  const dir = join(base, "no-ps");
  mkdirSync(dir, { recursive: true });
  return setEnv({ ...noProcfs(base), PATH: dir });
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
  const restore = setEnv({
    ...noProcfs(base),
    PATH: `${dir}:${process.env["PATH"] ?? "/bin:/usr/bin"}`,
  });
  return {
    observed,
    open: () => {
      writeFileSync(go, "go\n");
    },
    close: restore,
  };
};
