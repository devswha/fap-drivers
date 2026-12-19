import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { until, WAIT_MS } from "../src/conformance/waits.ts";
import { RESCAN_MS, type Watching } from "../src/core/disk/tail.ts";
import { noticedWatching } from "./support/notices.ts";
import { virtualClock } from "./support/virtual-clock.ts";

// A clause's wait on a state (a file exists, a value is written) looks again on each change notice
// and on its rescan, so a change no notice reports (macOS drops one made before its watch is armed,
// or while the process rebuilds its watches) costs one rescan, not the whole wait. Each test stands
// on an injected watch and a clock only it moves: no real time passes, and a deadline cannot pass
// for a wake-up.

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-state-wait-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// A watch that reports nothing, on a clock the test moves.
const deafOn = (clock: ReturnType<typeof virtualClock>["clock"]): Watching => ({
  ...clock,
  watch: () => ({ close: () => undefined }),
});

test("a state wait looks again on a change notice and returns once the check holds", async () => {
  // Its clock never moves: only the notice can wake the wait.
  const { watching, notice } = noticedWatching();
  let checks = 0;
  const check = () => {
    checks += 1;
    if (checks === 1) notice();
    return Promise.resolve(checks > 1);
  };

  const held = await until(check, [dir], WAIT_MS, watching);

  expect({ held, checks }).toEqual({ held: true, checks: 2 });
});

test("a state wait whose change goes unreported looks again on its rescan, before its deadline", async () => {
  const time = virtualClock();
  let written = false;
  let checks = 0;
  const check = () => {
    checks += 1;
    // The state is written right after the first look; no notice ever reports it.
    const holds = written;
    written = true;
    return Promise.resolve(holds);
  };

  const waiting = until(check, [dir], WAIT_MS, deafOn(time.clock));
  await time.advance(RESCAN_MS);

  expect({ held: await waiting, checks }).toEqual({ held: true, checks: 2 });
});

test("a state wait that never holds answers false at its deadline", async () => {
  const time = virtualClock();
  let checks = 0;
  const check = () => {
    checks += 1;
    return Promise.resolve(false);
  };

  const waiting = until(check, [dir], RESCAN_MS, deafOn(time.clock));
  await time.advance(RESCAN_MS);

  expect({ held: await waiting, checks }).toEqual({ held: false, checks: 2 });
});
