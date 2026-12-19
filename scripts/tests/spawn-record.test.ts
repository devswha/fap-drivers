import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForFile, writeJson } from "../src/core/disk/files.ts";
import { AWAIT_SPAWN, spawnRecorded, spawnWatch } from "../src/core/turn-runner/spawn-record.ts";
import {
  isLive,
  lockPath,
  readLock,
  recordSpawn,
  systemLiveness,
  takeGeneration,
} from "../src/core/process/lock.ts";
import { testEnv } from "./support/client.ts";
import { noticedWatching } from "./support/notices.ts";
import { makeRig } from "./support/rig.ts";

// A runner its launcher records after the spawn waits for that record before any work, so the
// record can never land after the thread was seen idle; a launcher that died will never write it.
// The wait wakes on the runner's own watch of its thread folder (spawnWatch, what spawnRecorded
// watches by default), here fed by the test's change notice, sent once the change is made; its
// rescan never comes, so a wait that does not look again on that notice fails the test instead of
// passing on the rescan. The watch also witnesses the wait itself: the trigger comes only once the
// runner is blocked on it with its call still pending, so a runner that went on without waiting
// fails at that first check.
const WAIT_LIMIT_MS = 10_000;
const witnessed = (thread: string) => {
  const { watching, notice } = noticedWatching();
  const source = spawnWatch(thread, undefined, watching);
  const entered = Promise.withResolvers<"waiting">();
  const next = () => {
    entered.resolve("waiting");
    return source.next();
  };
  return { changes: { ...source, next }, entered: entered.promise, notice };
};
const returned = (waiting: Promise<void>) => waiting.then(() => "returned" as const);

let dir: string | undefined;
let launcher: ReturnType<typeof Bun.spawn> | undefined;

afterEach(async () => {
  launcher?.kill("SIGKILL");
  await launcher?.exited;
  launcher = undefined;
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const claimedBy = async (pid: number): Promise<string> => {
  const thread = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-spawn-")));
  dir = thread;
  await writeJson(lockPath(thread, 1), { at: "2026-11-26T00:00:00.000Z", launcher: pid });
  return thread;
};

test(
  "a launched runner goes on once its live launcher has recorded the spawn",
  async () => {
    launcher = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
    const thread = await claimedBy(launcher.pid);
    const wait = witnessed(thread);
    const waiting = spawnRecorded(thread, 1, wait.changes);
    const first = await Promise.race([returned(waiting), wait.entered]);

    await recordSpawn(thread, 1, process.pid);
    wait.notice();

    expect([first, await returned(waiting)]).toEqual(["waiting", "returned"]);
  },
  WAIT_LIMIT_MS,
);

test(
  "a launched runner goes on once its launcher died without recording the spawn",
  async () => {
    launcher = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
    const thread = await claimedBy(launcher.pid);
    const wait = witnessed(thread);
    const waiting = spawnRecorded(thread, 1, wait.changes);
    const first = await Promise.race([returned(waiting), wait.entered]);

    launcher.kill("SIGKILL");
    await launcher.exited;
    // The death itself changes no file the runner watches; the next change in its folder is seen.
    await writeJson(join(thread, "unrelated.json"), {});
    wait.notice();

    expect([first, await returned(waiting)]).toEqual(["waiting", "returned"]);
  },
  WAIT_LIMIT_MS,
);

test("a launch its live launcher has not recorded yet is never taken over, whatever the clock says", async () => {
  launcher = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
  const thread = await claimedBy(launcher.pid);
  const late = { ...systemLiveness, now: () => Date.now() + 3_600_000 };

  const held = await isLive(await readLock(thread, late), late);
  launcher.kill("SIGKILL");
  await launcher.exited;
  const gone = await isLive(await readLock(thread, late), late);

  expect([held, gone]).toEqual([true, false]);
});

test("a recorded launch is live while its runner is, and only then", async () => {
  const runner = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
  launcher = runner;
  const thread = await claimedBy(process.pid);
  await recordSpawn(thread, 1, runner.pid);

  const held = await isLive(await readLock(thread));
  runner.kill("SIGKILL");
  await runner.exited;

  expect([held, await isLive(await readLock(thread))]).toEqual([true, false]);
});

// The runner as its launcher starts it (runner.ts with --await-spawn, its own default watch) on a
// real thread whose generation its live launcher claimed: it waits, and only then (the witness) is
// the spawn record written; the change notice that follows (SIGUSR2, tests/support/faults.ts)
// wakes it, and with nothing queued it exits. Its watch never rescans here (NO_RESCAN), so a wait
// that does not look again on that notice never ends.
test(
  "a runner started as its launcher starts it is woken by its spawn record",
  async () => {
    const rig = makeRig();
    launcher = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore" });
    const thread = await rig.thread({ mode: "print" });
    await takeGeneration(thread, 1, { at: new Date().toISOString(), launcher: launcher.pid });
    const waiting = join(rig.base, "runner-waiting");
    const runner = Bun.spawn(
      [
        process.execPath,
        "--preload",
        join(import.meta.dir, "support", "faults.ts"),
        join(import.meta.dir, "..", "src", "core", "turn-runner", "runner.ts"),
        thread,
        "1",
        AWAIT_SPAWN,
      ],
      {
        env: { ...testEnv(rig), WAIT_WITNESS: waiting, NO_RESCAN: "1" },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    try {
      expect(await waitForFile(waiting, WAIT_LIMIT_MS)).toBe(true);
      await recordSpawn(thread, 1, runner.pid);
      runner.kill("SIGUSR2");

      const code = await runner.exited;
      expect(code, await new Response(runner.stderr).text()).toBe(0);
    } finally {
      runner.kill("SIGKILL");
      await runner.exited;
      rig.dispose();
    }
  },
  WAIT_LIMIT_MS * 2,
);
