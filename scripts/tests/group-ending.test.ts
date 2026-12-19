import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { shellExecWith } from "../src/core/checks/check-exec.ts";
import { spawnChild } from "../src/core/process/child.ts";
import {
  endChildGroup,
  endGroup,
  isLeaderExited,
  signalGroup,
  stopGroup,
  systemProcesses,
  type GroupLeader,
  type Processes,
} from "../src/core/process/group-ending.ts";
import {
  freshReading,
  isAlive,
  processStart,
  ZOMBIE,
} from "../src/core/process/process-identity.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { versionOf } from "../src/device/harness-surfaces.ts";
import { testEnv } from "./support/client.ts";
import { driver as echoDriver } from "./support/echo-driver.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { safeSignal } from "./support/safe-signal.ts";

// A group whose leader has exited holds only exiting processes until the leader is reaped, and
// macOS refuses to signal it (EPERM) where Linux takes the signal. That refusal is forgiven only
// once the leader has exited; a group whose leader runs and refuses is a real error (sisyphuslabs/omo-harness-skill#223).

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

const refusedAsOnMacos = (): Error =>
  Object.assign(new Error("kill() failed: EPERM: Operation not permitted"), {
    code: "EPERM",
    syscall: "kill",
  });

// Every signal is refused as macOS refuses one to a group of exited processes; whether the leader
// has exited is the system's own answer.
const refusingEvery: Processes = {
  kill: () => {
    throw refusedAsOnMacos();
  },
  leaderExited: systemProcesses.leaderExited,
};

test("a version probe whose exited group refuses the signal still answers its version", async () => {
  const binary = join(rig.base, "probe");
  writeFileSync(binary, "#!/bin/sh\necho 'probe 1.2.3'\n");
  chmodSync(binary, 0o755);
  const { settings } = connect({ env: testEnv(rig), home: rig.base });

  const version = await versionOf(settings, echoDriver(kit), binary, refusingEvery);

  expect(version).toBe("probe 1.2.3");
});

test("a group whose leader still runs and refuses the signal is an error", async () => {
  const child = Bun.spawn(["sleep", "600"], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    const ended = await endGroup(child.pid, "SIGTERM", refusingEvery).then(
      () => "ended",
      (error: unknown) => String(error),
    );

    expect(ended).toContain("EPERM");
  } finally {
    signalGroup(child.pid, "SIGKILL");
    await child.exited;
  }
});

const waitUntilExited = async (pid: number): Promise<void> => {
  const deadline = Date.now() + 5_000;
  while (
    Date.now() < deadline &&
    isAlive(pid) &&
    (await freshReading(() => processStart(pid))) !== ZOMBIE
  ) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
};

test("isLeaderExited returns true when a live leader is reaped during startedAt and false while still alive", async () => {
  let checks = 0;
  const reapedDuringLookup = await isLeaderExited(
    12345,
    () => {
      checks += 1;
      return checks === 1;
    },
    () => Promise.resolve(undefined),
  );
  expect(reapedDuringLookup).toBe(true);

  const stillAlive = await isLeaderExited(
    12345,
    () => true,
    () => Promise.resolve(undefined),
    () => Promise.resolve(true),
  );
  expect(stillAlive).toBe(false);
});

test("endGroup forgives EPERM when an exiting child is reaped concurrently during leaderExited", async () => {
  for (let i = 0; i < 20; i++) {
    const child = Bun.spawn(["/bin/sh", "-c", "exit 0"], {
      detached: true,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    try {
      await new Response(child.stdout).text();
      // Pipe EOF occurs during kernel exit_files() before exit_notify() marks EXIT_ZOMBIE.
      await waitUntilExited(child.pid);
      const settled = await endGroup(child.pid, "SIGTERM", refusingEvery).then(
        () => "ended",
        (error: unknown) => String(error),
      );
      expect(settled).toBe("ended");
    } finally {
      await child.exited;
    }
  }
});

test("endChildGroup forgives exited-leader EPERM, stops once ENDED, and throws on a running leader", async () => {
  const dir = rig.base;
  const noop = () => undefined;
  const child = spawnChild(
    {
      argv: ["/bin/sh", "-c", "sleep 60"],
      cwd: dir,
      env: testEnv(rig),
      stdin: { kind: "ignore" },
      scope: "turn",
    },
    { stdout: join(dir, "out"), stderr: join(dir, "err"), onLine: noop },
    () => {
      throw refusedAsOnMacos();
    },
  );
  try {
    const refused = await endChildGroup(child.pid, "SIGKILL", {
      kill: () => {
        throw refusedAsOnMacos();
      },
      leaderExited: () => Promise.resolve(false),
    }).then(
      () => "ended",
      (error: unknown) => String(error),
    );
    expect(refused).toContain("EPERM");
    await endChildGroup(child.pid, "SIGKILL", {
      kill: noop,
      leaderExited: () => Promise.resolve(true),
    });
  } finally {
    await endGroup(child.pid, "SIGKILL");
    await child.drained;
    await child.exited;
  }
  await endChildGroup(child.pid, "SIGKILL", {
    kill: () => {
      throw new Error("should not signal ENDED group");
    },
    leaderExited: () => Promise.resolve(false),
  });
});

test("isLeaderExited counts a live-answering leader the process table no longer lists as exited", async () => {
  const unlisted = await isLeaderExited(
    12345,
    () => true,
    () => Promise.resolve(undefined),
    () => Promise.resolve(false),
  );
  const unreadable = await isLeaderExited(
    12345,
    () => true,
    () => Promise.resolve(undefined),
    () => Promise.resolve(undefined),
  );

  expect([unlisted, unreadable]).toEqual([true, false]);
});

// A group whose leader has exited is waited for and never signalled, so no signal lands in the
// window between the exit and the reaping where macOS refuses it; a leader that runs is signalled;
// and a check whose kill the system refuses rejects instead of throwing from its abort listener
// (code-yeongyu/fap-drivers#17).

const recording = (exited: boolean, refuse = false) => {
  const signals: number[] = [];
  const processes: Processes = {
    kill: (target) => {
      signals.push(target);
      if (refuse) throw refusedAsOnMacos();
    },
    leaderExited: () => Promise.resolve(exited),
  };
  return { signals, processes };
};

const leader = (exitCode: number | null = null): GroupLeader => ({
  pid: 4242,
  exitCode,
  signalCode: null,
  exited: Promise.resolve(0),
});

test("a leader that exited but is not reaped yet is waited for, never signalled", async () => {
  const { signals, processes } = recording(true, true);

  await stopGroup(leader(), "SIGTERM", processes);

  expect(signals).toEqual([]);
});

test("a leader Bun already reaped is not signalled", async () => {
  const { signals, processes } = recording(false);

  await stopGroup(leader(0), "SIGTERM", processes);

  expect(signals).toEqual([]);
});

test("a leader that runs is signalled as a group", async () => {
  const { signals, processes } = recording(false);

  await stopGroup(leader(), "SIGTERM", processes);

  expect(signals).toEqual([-4242]);
});

test("an aborted check whose kill the system reports refused rejects with that refusal", async () => {
  const abort = new AbortController();
  // The signal reaches the group, so nothing is left running, and is then reported refused.
  const deliveredThenRefused: Processes = {
    kill: (target, signal) => {
      safeSignal(Math.abs(target), signal, target < 0 ? "group" : "process");
      throw refusedAsOnMacos();
    },
    leaderExited: () => Promise.resolve(false),
  };
  const check = shellExecWith(deliveredThenRefused)({
    command: "sleep 30",
    cwd: "/",
    env: { PATH: process.env["PATH"] ?? "" },
    signal: abort.signal,
  });

  abort.abort();

  expect(
    await check.then(
      () => "ended",
      (error: unknown) => String(error),
    ),
  ).toContain("EPERM");
});

test("an aborted check whose group takes the signal ends with the signal's exit code", async () => {
  const abort = new AbortController();
  const check = shellExecWith(systemProcesses)({
    command: "sleep 30",
    cwd: "/",
    env: { PATH: process.env["PATH"] ?? "" },
    signal: abort.signal,
  });

  abort.abort();

  expect((await check).exit_code).toBe(137);
});
