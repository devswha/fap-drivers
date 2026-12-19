import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventsFile } from "../src/core/events/events.ts";
import { now, writeJson } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { isAlive, lockPath, processStart, systemLiveness } from "../src/core/process/lock.ts";
import type { Processes } from "../src/core/process/group-ending.ts";
import { endOrphan, ORPHAN_EXIT_MS } from "../src/core/turn-runner/recover.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { claimTurn, finishTurn, readResult, turnFiles } from "../src/core/thread-store/turns.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { safeSignal } from "./support/safe-signal.ts";

const T1 = TurnId("t0001");

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

// Stands in for the harness a dead runner left running, in a group of its own as a harness is.
const orphan = () =>
  Bun.spawn(["sleep", "600"], {
    env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });

const FINISHED = [
  '{"type":"session","id":"s1"}',
  '{"type":"text","text":"echo: a"}',
  '{"type":"done"}',
];
const CUT = ['{"type":"session","id":"s1"}', '{"type":"text","text":"echo: a"}'];

test.each([
  ["the raw file holds the last frame", FINISHED, "gone", "success", "echo: a"],
  ["the raw file has no last frame", CUT, "gone", "lost", ""],
  [
    "the orphan was still running and ended on takeover",
    FINISHED,
    "killable",
    "success",
    "echo: a",
  ],
  ["the orphan start time is unknown so it stays untouched", FINISHED, "unknown", "lost", ""],
] as const)("a print turn whose runner died: %s", async (_case, frames, state, status, answer) => {
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "a");
  await claimTurn(dir, T1);
  writeFileSync(turnFiles(dir, T1).raw, `${frames.join("\n")}\n`);
  const harness = state === "gone" ? undefined : orphan();
  const child =
    harness === undefined
      ? {}
      : state === "killable"
        ? { child_pid: harness.pid, child_started_at: await processStart(harness.pid) }
        : { child_pid: harness.pid };
  await writeJson(lockPath(dir, 1), { at: now(), released_at: now(), turn_id: T1, ...child });

  try {
    await runThread(dir);
    if (state === "killable" && harness !== undefined) {
      await harness.exited;
      expect(harness.signalCode).toBe("SIGKILL");
    }
    expect(await readResult(dir, T1)).toMatchObject({ status, response: answer });
    expect(rig.fake().filter((line) => line.kind === "launch")).toHaveLength(0);
  } finally {
    harness?.kill("SIGKILL");
    await harness?.exited;
  }
});

test("endOrphan waits boundedly with virtual time until an orphan exits or exceeds ORPHAN_EXIT_MS", async () => {
  const dir = await rig.thread({ mode: "print" });
  const harness = orphan();
  const child_started_at = await processStart(harness.pid);
  await writeJson(lockPath(dir, 1), {
    at: now(),
    released_at: now(),
    child_pid: harness.pid,
    child_started_at,
  });

  try {
    let time = 1_000;
    let checks = 0;
    const exitsSoon: typeof systemLiveness = {
      alive: () => {
        checks += 1;
        return checks <= 3;
      },
      startedAt: () => Promise.resolve(child_started_at),
      now: () => time,
    };
    const fakeSleep = (ms: number) => {
      time += ms;
      return Promise.resolve();
    };
    expect(await endOrphan(dir, 2, exitsSoon, fakeSleep)).toBe(false);
    expect(time).toBeGreaterThan(1_000);
    expect(time - 1_000).toBeLessThan(ORPHAN_EXIT_MS);

    let stuckTime = 5_000;
    const neverExits: typeof systemLiveness = {
      alive: () => true,
      startedAt: () => Promise.resolve(child_started_at),
      now: () => stuckTime,
    };
    const stuckSleep = (ms: number) => {
      stuckTime += ms;
      return Promise.resolve();
    };
    expect(await endOrphan(dir, 2, neverExits, stuckSleep)).toBe(true);
    expect(stuckTime).toBeGreaterThanOrEqual(5_000 + ORPHAN_EXIT_MS);
  } finally {
    await harness.exited;
  }
});

test("a runner that refuses the thread still ends its dead predecessor's harness and writes the cut turn lost", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "a");
  await claimTurn(dir, T1);
  const harness = orphan();
  const child = { child_pid: harness.pid, child_started_at: await processStart(harness.pid) };
  await writeJson(lockPath(dir, 1), { at: now(), released_at: now(), turn_id: T1, ...child });
  appendFileSync(join(rig.base, "echo-rpc.ts"), "// changed since the thread was created\n");

  await runThread(dir);
  // Ends the harness if the runner left it, so what ended it tells the two apart.
  harness.kill("SIGTERM");
  await harness.exited;

  const written = await readResult(dir, T1);
  expect([harness.signalCode, written?.status]).toEqual(["SIGKILL", "lost"]);
});

test("a dead runner's harness whose start time cannot be read counts as running and is left alone", async () => {
  const dir = await rig.thread({ mode: "print" });
  const harness = orphan();
  const child_started_at = await processStart(harness.pid);
  const lock = { at: now(), released_at: now(), child_pid: harness.pid, child_started_at };
  await writeJson(lockPath(dir, 1), lock);
  const blind = { ...systemLiveness, startedAt: () => Promise.resolve(undefined) };

  const running = await endOrphan(dir, 2, blind);
  const spared = isAlive(harness.pid);
  harness.kill("SIGKILL");
  await harness.exited;

  expect([running, spared]).toEqual([true, true]);
});

test("a harness left two runners back is ended by the runner that starts now", async () => {
  const dir = await rig.thread({ mode: "print" });
  const harness = orphan();
  const child = { child_pid: harness.pid, child_started_at: await processStart(harness.pid) };
  await writeJson(lockPath(dir, 1), { at: now(), released_at: now(), ...child });
  // The runner in between died right after taking the lock, so it recorded no child.
  await writeJson(lockPath(dir, 2), { at: now(), released_at: now() });

  const running = await endOrphan(dir, 3);
  // Ends the harness if the lookup left it, so what ended it tells the two apart.
  harness.kill("SIGTERM");
  await harness.exited;

  expect([running, harness.signalCode]).toEqual([false, "SIGKILL"]);
});

// A harness that exits between the identity look and the signal is not reaped yet, and macOS
// refuses to signal its group then (EPERM): ending it is no failure of the runner that starts now.
const refusedAsOnMacos = (): Error =>
  Object.assign(new Error("kill() failed: EPERM: Operation not permitted"), {
    code: "EPERM",
    syscall: "kill",
  });

test("a dead runner's harness that exits as it is ended does not fail the runner that starts now", async () => {
  const dir = await rig.thread({ mode: "print" });
  const harness = orphan();
  const child = { child_pid: harness.pid, child_started_at: await processStart(harness.pid) };
  await writeJson(lockPath(dir, 1), { at: now(), released_at: now(), ...child });
  // The signal reaches the group, and the system then answers as macOS does in that window.
  const exitingAsSignalled: Processes = {
    kill: (target, signal) => {
      safeSignal(Math.abs(target), signal, target < 0 ? "group" : "process");
      throw refusedAsOnMacos();
    },
    leaderExited: () => Promise.resolve(true),
  };

  const untilExited = async (): Promise<void> => {
    await harness.exited;
  };

  const running = await endOrphan(dir, 2, systemLiveness, untilExited, exitingAsSignalled);
  await harness.exited;

  expect([running, harness.signalCode]).toEqual([false, "SIGKILL"]);
});

test("a dead runner's harness that runs on and refuses the signal is a real refusal", async () => {
  const dir = await rig.thread({ mode: "print" });
  const harness = orphan();
  const child = { child_pid: harness.pid, child_started_at: await processStart(harness.pid) };
  await writeJson(lockPath(dir, 1), { at: now(), released_at: now(), ...child });
  const refusing: Processes = {
    kill: () => {
      throw refusedAsOnMacos();
    },
    leaderExited: () => Promise.resolve(false),
  };

  const ended = await endOrphan(dir, 2, systemLiveness, () => Promise.resolve(), refusing).then(
    () => "ended",
    (error: unknown) => String(error),
  );
  harness.kill("SIGKILL");
  await harness.exited;

  expect(ended).toContain("EPERM");
});

test("a result written without its ending event gets that event once, however often a runner starts", async () => {
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "a");
  await claimTurn(dir, T1);
  await finishTurn(dir, { turn_id: T1, status: "lost", response: "", ended_at: now() });

  await runThread(dir);
  await runThread(dir);

  const log = existsSync(eventsFile(dir)) ? readFileSync(eventsFile(dir), "utf8") : "";
  const ended = log.split("\n").filter((line) => line.includes('"turn_ended"'));
  expect(ended.map((line): unknown => JSON.parse(line))).toEqual([
    expect.objectContaining({ turn_id: "t0001", status: "lost" }),
  ]);
});

test("endOrphan forgives EPERM once an orphan exits and throws when a live leader refuses", async () => {
  const dir = await rig.thread({ mode: "print" });
  const harness = orphan();
  const child_started_at = await processStart(harness.pid);
  await writeJson(lockPath(dir, 1), {
    at: now(),
    released_at: now(),
    child_pid: harness.pid,
    child_started_at,
  });
  let leaderExited = false;
  let alive = true;
  let attempts = 0;
  const liveness = {
    ...systemLiveness,
    alive: () => alive,
    startedAt: () => Promise.resolve(alive ? child_started_at : undefined),
  };
  const epermOnce = {
    kill: (target: number) => {
      attempts += 1;
      harness.kill("SIGKILL");
      if (leaderExited) alive = false;
      throw Object.assign(new Error(`kill ${target} EPERM`), { code: "EPERM" });
    },
    leaderExited: async () => {
      await harness.exited;
      return leaderExited;
    },
  };
  const refused = await endOrphan(dir, 2, liveness, () => Promise.resolve(), epermOnce).then(
    () => "ended",
    (error: unknown) => String(error),
  );
  expect(refused).toContain("EPERM");
  leaderExited = true;
  expect(await endOrphan(dir, 2, liveness, () => Promise.resolve(), epermOnce)).toBe(false);
  expect(attempts).toBe(2);
  await harness.exited;
});
