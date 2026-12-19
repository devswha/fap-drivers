import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until } from "../src/conformance/waits.ts";
import { safeSignal } from "./support/safe-signal.ts";
import { isZombie, makeZombie } from "./support/zombie.ts";

// The fixture behind every unreaped-zombie test (sisyphuslabs/omo-harness-skill#197): the pid it hands back is a zombie when it
// returns, stays one while other processes come and go, and is gone once disposed.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "zombie-fixture-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const exists = (pid: number): boolean => {
  try {
    return safeSignal(pid, 0);
  } catch {
    return false;
  }
};

test("the pid makeZombie hands back is an unreaped zombie, and still one after other children exit", async () => {
  const zombie = await makeZombie(dir);
  const other = await makeZombie(dir);
  try {
    expect(await isZombie(zombie.pid)).toBe(true);
    expect(exists(zombie.pid)).toBe(true);

    await Promise.all(
      Array.from(
        { length: 8 },
        () => Bun.spawn(["true"], { stdio: ["ignore", "ignore", "ignore"] }).exited,
      ),
    );
    other.dispose();

    expect(await isZombie(zombie.pid)).toBe(true);
    expect(exists(zombie.pid)).toBe(true);
  } finally {
    zombie.dispose();
    other.dispose();
  }
}, 30_000);

// The shell reaps a background child that exits before the shell has become `sleep` (sisyphuslabs/omo-harness-skill#197): a shell
// held a moment before its exec still hands back a zombie, because the child dies only after it.
test("a zombie whose parent is slow to exec is still unreaped when handed back", async () => {
  const zombie = await makeZombie(dir, "i=0; while [ $i -lt 100000 ]; do i=$((i+1)); done");
  try {
    expect(await isZombie(zombie.pid)).toBe(true);
    expect(exists(zombie.pid)).toBe(true);
  } finally {
    zombie.dispose();
  }
}, 30_000);

test("dispose ends the parent, and the zombie is reaped", async () => {
  const zombie = await makeZombie(dir);
  zombie.dispose();
  expect(await until(async () => !exists(zombie.pid), [], 10_000)).toBe(true);
}, 30_000);
