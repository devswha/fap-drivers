import { dlopen, FFIType } from "bun:ffi";
import { closeSync, readFileSync, writeSync } from "node:fs";

// What spawnChild starts in place of a harness, as the leader of the new process group. It
// leaves one process of the runner's in that group (the anchor) and then becomes the harness
// with execve, so the harness keeps the pid the runner was handed and stays its direct child.
// The harness's environment arrives on a pipe and is handed to execve as it is: nothing in
// between reads a variable, drops one for its name or adds one, as a shell in this place would.
// This process itself runs with no environment, in a folder of ours, so a setting meant for the
// harness (a Bun option, a bunfig or an env file in its working folder) never reaches it.
export const ANCHOR_FD = 3;
export const ENV_FD = 4;
export const CWD_FD = 5;
export const CWD_FROM_FD = "--cwd-fd";

// The anchor ignores the signals a group is sent and reads the pipe whose other end only the
// runner holds, so it lives until the runner kills the group, closes the pipe or dies. The shell
// that starts it exits at once, which leaves the anchor nobody's child: the harness never has
// a child to wait for that it did not start.
const ANCHOR = `( trap "" INT TERM HUP QUIT; exec <&${ANCHOR_FD} ${ANCHOR_FD}<&-; read -r _ ) &`;

/**
 * With this first argument the anchor also ends its group once the pipe ends, which is when the
 * runner closes it or dies, however it dies: a terminal the host started for an agent
 * (wire/acp/terminal.ts) dies with the runner. The anchor runs with an empty environment, so
 * nothing handed to the command (an exported shell function, a changed PATH) reaches it.
 */
export const END_GROUP_WITH_RUNNER = "--end-group-with-runner";
const GUARD = `( trap "" INT TERM HUP QUIT; exec <&${ANCHOR_FD} ${ANCHOR_FD}<&-; read -r _; kill -KILL 0 ) &`;

// What a shell answers for a command it cannot run, which callers of a harness already read.
const CANNOT_RUN = 126;

// Text that was cut off (the runner died or its write failed part-way) does not parse, so a
// harness is never started with half of its environment.
const parseEnv = (text: string): Record<string, string> | undefined => {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return undefined;
  const entries = Object.entries(json);
  return entries.every((entry): entry is [string, string] => typeof entry[1] === "string")
    ? Object.fromEntries(entries)
    : undefined;
};

const refuse = (file: string, problem: string): never => {
  writeSync(2, `${file}: ${problem}\n`);
  return process.exit(CANNOT_RUN);
};

const become = async (
  cwd: string,
  file: string,
  argv: readonly string[],
  anchorScript: string,
): Promise<never> => {
  const env = parseEnv(readFileSync(ENV_FD, "utf8"));
  closeSync(ENV_FD);
  if (env === undefined) return refuse(file, "its environment did not arrive whole");
  const anchor = Bun.spawn(["/bin/sh", "-c", anchorScript], {
    env: {},
    stdio: ["ignore", "ignore", "ignore", ANCHOR_FD],
  });
  await anchor.exited;
  closeSync(ANCHOR_FD);
  // Bun ignores SIGPIPE and SIGXFSZ, and execve keeps an ignored signal ignored, so the harness
  // and every shell it starts would too (a `cmd | head` would no longer end). A handled signal
  // is reset to its default by execve, so these two get a handler first.
  for (const signal of ["SIGPIPE", "SIGXFSZ"] as const) process.on(signal, () => undefined);
  try {
    if (cwd === CWD_FROM_FD) {
      const libc = dlopen(process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6", {
        fchdir: { args: [FFIType.i32], returns: FFIType.i32 },
      });
      if (libc.symbols.fchdir(CWD_FD) !== 0) throw new Error(`fchdir(${CWD_FD}) failed`);
      closeSync(CWD_FD);
    } else {
      process.chdir(cwd);
    }
    process.execve?.(file, argv, env);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return refuse(file, error.message);
  }
  return refuse(file, "this Bun has no process.execve to start it with");
};

if (import.meta.main) {
  const given = process.argv.slice(2);
  const guarded = given[0] === END_GROUP_WITH_RUNNER;
  const [cwd, file, ...argv] = guarded ? given.slice(1) : given;
  if (cwd === undefined || file === undefined) {
    throw new TypeError(
      `usage: exec-harness.ts [${END_GROUP_WITH_RUNNER}] <cwd> <file> <argv0> [argument...]`,
    );
  }
  await become(cwd, file, argv, guarded ? GUARD : ANCHOR);
}
