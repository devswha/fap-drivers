import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processStart } from "../src/core/lock.ts";
import { takePointerLock } from "../src/device/pointer-lock.ts";
import { remotesDir } from "../src/device/pointers.ts";

// A pointer lock names its holder by pid and start time. A lock whose pid lives but belongs to
// another process now (the pid was used again) is its first owner's, left behind: it is taken
// over at once instead of waited on forever.

let state: string;

beforeEach(() => {
  state = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-pointer-lock-")));
});

afterEach(() => {
  rmSync(state, { recursive: true, force: true });
});

test("a pointer lock whose pid now belongs to another process is taken over", async () => {
  const lock = join(remotesDir(state), "locks", "p1");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "pid"), `${process.pid}\nThu Jan  1 00:00:00 1970`);

  const release = await takePointerLock(state, "p1");
  const holder = readFileSync(join(lock, "pid"), "utf8");
  await release();

  expect(holder).toBe(`${process.pid}\n${(await processStart(process.pid)) ?? ""}`);
});
