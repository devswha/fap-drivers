import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processStart } from "../src/core/process/lock.ts";
import type { Watching } from "../src/core/disk/tail.ts";
import { EMPTY_LOCK_GRACE_MS, takeLock, takePointerLock } from "../src/device/pointer-lock.ts";
import { remotesDir } from "../src/device/pointers.ts";
import { virtualClock } from "./support/virtual-clock.ts";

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

const deafOn = (clock: ReturnType<typeof virtualClock>["clock"]): Watching => ({
  ...clock,
  watch: () => ({ close: () => undefined }),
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

test("an empty lock directory is preserved before the grace period and reclaimed once it elapses", async () => {
  const locks = join(remotesDir(state), "locks");
  const lock = join(locks, "p-empty");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, ".pid.999999.tmp"), "999999");

  const time = virtualClock();
  const watching = deafOn(time.clock);
  let acquired = false;
  const taking = takeLock(locks, "p-empty", { watching }).then((release) => {
    acquired = true;
    return release;
  });

  await time.advance(EMPTY_LOCK_GRACE_MS - 1);
  expect({ acquired, sentinelStillPresent: existsSync(join(lock, ".pid.999999.tmp")) }).toEqual({
    acquired: false,
    sentinelStillPresent: true,
  });

  await time.advance(50);
  const release = await taking;
  expect({
    acquired,
    sentinelPresent: existsSync(join(lock, ".pid.999999.tmp")),
    holder: readFileSync(join(lock, "pid"), "utf8"),
  }).toEqual({
    acquired: true,
    sentinelPresent: false,
    holder: `${process.pid}\n${(await processStart(process.pid)) ?? ""}`,
  });
  await release();
});

test("an empty lock whose live holder writes its pid before grace elapses is kept instead of stolen", async () => {
  const locks = join(remotesDir(state), "locks");
  const lock = join(locks, "p-slow-writer");
  mkdirSync(lock, { recursive: true });

  const time = virtualClock();
  const controller = new AbortController();
  const taking = takeLock(locks, "p-slow-writer", {
    watching: deafOn(time.clock),
    signal: controller.signal,
  });

  await time.advance(EMPTY_LOCK_GRACE_MS - 500);
  writeFileSync(join(lock, "pid"), `${process.pid}\n${(await processStart(process.pid)) ?? ""}`);

  await time.advance(1_000);
  expect(readFileSync(join(lock, "pid"), "utf8")).toContain(String(process.pid));

  controller.abort(new Error("done"));
  let aborted = "";
  try {
    await taking;
  } catch (error) {
    aborted = error instanceof Error ? error.message : String(error);
  }
  expect(aborted).toBe("done");
});
