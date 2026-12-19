import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeJson } from "../src/core/disk/files.ts";
import { spawnRecorded } from "../src/core/turn-runner/spawn-record.ts";
import { lockPath } from "../src/core/process/lock.ts";
import { takePointerLock } from "../src/device/pointer-lock.ts";
import { makeZombie } from "./support/zombie.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-round13-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// How long a wait that should return at once may take before the test calls it stuck.
const STUCK_MS = 3_000;
const settles = (waiting: Promise<unknown>) =>
  Promise.race([
    waiting.then(() => "returned" as const),
    new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), STUCK_MS)),
  ]);

// A killed holder its parent has not reaped runs nothing and holds nothing: a pointer lock that
// names only its pid (a lock from before start times) is taken over at once.
test("a pointer lock whose pid-only holder is an unreaped zombie is taken over", async () => {
  const zombie = await makeZombie(dir);
  try {
    const locks = join(dir, "remotes", "locks", "device-1");
    mkdirSync(locks, { recursive: true });
    writeFileSync(join(locks, "pid"), `${zombie.pid}\n`);

    const taken = takePointerLock(dir, "device-1");

    expect(await settles(taken)).toBe("returned");
    await (
      await taken
    )();
  } finally {
    zombie.dispose();
  }
}, 30_000);

// A launcher that was killed and not yet reaped will never record its spawn: the runner waiting
// for that record goes on at once instead of waiting for the reap.
test("a runner whose launcher is an unreaped zombie does not wait for its spawn record", async () => {
  const zombie = await makeZombie(dir);
  try {
    const thread = join(dir, "thread");
    mkdirSync(thread);
    await writeJson(lockPath(thread, 1), { at: new Date().toISOString(), launcher: zombie.pid });

    expect(await settles(spawnRecorded(thread, 1))).toBe("returned");
  } finally {
    zombie.dispose();
  }
}, 30_000);
