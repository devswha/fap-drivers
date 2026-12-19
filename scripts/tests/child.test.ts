import { afterEach, beforeEach, expect, test } from "bun:test";
import { startRpcChild } from "../src/driver-kit/rpc-child.ts";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendEnv, spawnChild } from "../src/core/process/child.ts";
import { signalGroup, type Kill } from "../src/core/process/group-ending.ts";
import { hasCode } from "../src/core/disk/files.ts";
import { isAlive } from "../src/core/process/process-identity.ts";
import { safeSignal } from "./support/safe-signal.ts";

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-child-"));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

// Signal 0 reaches a group only while a process is still in it.
const hasMember = (group: number): boolean => {
  try {
    safeSignal(-group, 0, "group");
    return true;
  } catch (error) {
    if (hasCode(error, "ESRCH")) return false;
    throw error;
  }
};

test("a harness that exits alone is signalled once while its group still has a member and never after", async () => {
  const memberAtSignal: boolean[] = [];
  const kill: Kill = (target, signal) => {
    memberAtSignal.push(hasMember(target));
    safeSignal(Math.abs(target), signal, target < 0 ? "group" : "process");
  };
  const child = spawnChild(
    {
      argv: ["true"],
      scope: "turn",
      cwd: base,
      env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin" },
      stdin: { kind: "ignore" },
    },
    { stdout: join(base, "out"), stderr: join(base, "err"), onLine: () => undefined },
    kill,
  );

  await child.exited;
  // A caller that still holds the pid, as an escalation timer or a driver's stop may.
  signalGroup(child.pid, "SIGKILL");
  await child.drained;

  expect(memberAtSignal).toEqual([true]);
});

test("a group that refuses the last signal after its harness exited still lets the child settle", async () => {
  const kill: Kill = (target, signal) => {
    if (target < 0 && signal === "SIGKILL") {
      throw Object.assign(new Error("kill() failed: EPERM"), { code: "EPERM" });
    }
    safeSignal(Math.abs(target), signal, target < 0 ? "group" : "process");
  };
  const child = spawnChild(
    {
      argv: ["true"],
      scope: "turn",
      cwd: base,
      env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin" },
      stdin: { kind: "ignore" },
    },
    { stdout: join(base, "out"), stderr: join(base, "err"), onLine: () => undefined },
    kill,
  );

  expect(await child.exited).toEqual({ code: 0, signal: null });
  await child.drained;
});

test("a group that refuses a signal while its harness still runs is an error", async () => {
  let refuse = true;
  const kill: Kill = (target, signal) => {
    if (refuse && target < 0) {
      throw Object.assign(new Error("kill() failed: EPERM"), { code: "EPERM" });
    }
    safeSignal(Math.abs(target), signal, target < 0 ? "group" : "process");
  };
  const child = spawnChild(
    {
      argv: ["sleep", "600"],
      scope: "turn",
      cwd: base,
      env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin" },
      stdin: { kind: "ignore" },
    },
    { stdout: join(base, "out"), stderr: join(base, "err"), onLine: () => undefined },
    kill,
  );

  let thrown: unknown;
  try {
    signalGroup(child.pid, "SIGTERM");
  } catch (error) {
    thrown = error;
  }
  refuse = false;
  signalGroup(child.pid, "SIGKILL");
  await child.exited;
  await child.drained;

  expect(thrown).toMatchObject({ code: "EPERM" });
});

// More than the pipe between two processes takes in one write: 20 kB is past what it holds on
// macOS, 320 kB past what it holds on Linux.
const wide = (count: number): Record<string, string> =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [`WIDE_${index}`, String(index % 10).repeat(4000)]),
  );

test.each([
  ["a name no shell would pass on", { KEEP: "control", "app.profile": "staging" }],
  ["20 kB of it", wide(5)],
  ["320 kB of it", wide(80)],
])("a child starts with exactly the environment it was given: %s", async (_case, env) => {
  const printed: string[] = [];
  const child = spawnChild(
    { argv: ["/usr/bin/env"], scope: "turn", cwd: base, env, stdin: { kind: "ignore" } },
    {
      stdout: join(base, "out"),
      stderr: join(base, "err"),
      onLine: (line) => {
        printed.push(line);
      },
    },
  );

  await child.exited;
  await child.drained;

  const given = Object.entries(env).map(([name, value]) => `${name}=${value}`);
  expect(printed.sort()).toEqual(given.sort());
});

const run = async (argv: readonly string[]): Promise<string[]> => {
  const printed: string[] = [];
  const child = spawnChild(
    { argv, scope: "turn", cwd: base, env: { PATH: "/bin:/usr/bin" }, stdin: { kind: "ignore" } },
    {
      stdout: join(base, "out"),
      stderr: join(base, "err"),
      onLine: (line) => {
        printed.push(line);
      },
    },
  );
  await child.exited;
  await child.drained;
  return printed;
};

test("a failed stderr copy reports failure only after the child can no longer write", async () => {
  const stderr = join(base, "err");
  const child = spawnChild(
    {
      argv: ["sh", "-c", "read -r start; echo error >&2; read -r finish; echo late"],
      cwd: base,
      env: { PATH: process.env["PATH"] ?? "" },
      scope: "turn",
      stdin: { kind: "pipe" },
    },
    { stdout: join(base, "raw"), stderr, onLine: () => undefined },
  );
  try {
    const rpc = startRpcChild(child, { model: "m", reasoning: undefined });
    rmSync(stderr);
    mkdirSync(stderr);
    child.stdin?.write("start\n");
    const [exit] = await Promise.allSettled([child.exited, child.drained]);
    expect(exit.status === "rejected" && hasCode(exit.reason, "EISDIR")).toBe(true);
    expect(rpc.alive()).toBe(false);
    expect(rpc.send({ type: "stale" })).toBe(false);
    expect(isAlive(child.pid)).toBe(false);
  } finally {
    signalGroup(child.pid, "SIGKILL");
  }
});

// A version manager's shim (mise, asdf) or a test gate stands where `bun` is on PATH and cannot
// run in the empty environment the launcher gets. The runner is a process of its own whose PATH
// finds the shim first.
test("a bun on PATH that cannot run without an environment does not stop a harness", async () => {
  const shims = join(base, "shims");
  mkdirSync(shims);
  writeFileSync(join(shims, "bun"), '#!/bin/sh\n[ -n "$HOME" ] || exit 127\nexit 127\n', {
    mode: 0o755,
  });
  const script = [
    `import { spawnChild } from ${JSON.stringify(join(import.meta.dir, "..", "src", "core", "process", "child.ts"))};`,
    `const lines = [];`,
    `const child = spawnChild({ argv: ["/bin/sh", "-c", "echo started"], scope: "turn", cwd: ${JSON.stringify(base)}, env: { PATH: "/bin:/usr/bin" }, stdin: { kind: "ignore" } }, { stdout: ${JSON.stringify(join(base, "out"))}, stderr: ${JSON.stringify(join(base, "err"))}, onLine: (line) => lines.push(line) });`,
    `await child.exited; await child.drained; console.log(JSON.stringify(lines));`,
  ].join("\n");
  writeFileSync(join(base, "runner.ts"), script);
  const runner = Bun.spawn([process.execPath, join(base, "runner.ts")], {
    env: { PATH: `${shims}:/bin:/usr/bin`, HOME: base },
    stdout: "pipe",
    stderr: "pipe",
  });

  const printed = (await new Response(runner.stdout).text()).trim();
  await runner.exited;

  expect(printed).toBe(JSON.stringify(["started"]));
});

test("a harness gets SIGPIPE back at its default, so a pipeline it runs still ends", async () => {
  expect(await run(["/bin/sh", "-c", "kill -PIPE $$; echo still running"])).toEqual([]);
});

// A write that fails on this side (a closed descriptor here) is reported to the caller, which
// records it as the turn's error; the runner is never left with an unhandled rejection.
test("an environment that cannot be handed over is reported, not thrown", async () => {
  const pipe = openSync(join(base, "env"), "w");
  closeSync(pipe);
  const reported: string[] = [];

  await sendEnv(pipe, { A: "1" }, (error) => reported.push(error.message));

  expect(reported).toHaveLength(1);
});
