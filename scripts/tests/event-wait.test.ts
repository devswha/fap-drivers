import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { untilEvent } from "../src/conformance/waits.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-event-wait-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// The wait on a condition re-checks only at its start, on a file event and once at its deadline:
// with nothing changing, a deadline past the watch's rescan interval sees exactly two checks.
test("an event wait checks once at its start and once at its deadline when nothing changes", async () => {
  let checks = 0;
  const check = () => {
    checks += 1;
    return Promise.resolve(false);
  };

  const held = await untilEvent(check, [dir], 6_000);

  expect({ held, checks }).toEqual({ held: false, checks: 2 });
}, 30_000);

test("an event wait checks again on a file event and returns once the check holds", async () => {
  const ref = join(dir, "session.json");
  let checks = 0;
  const check = () => {
    checks += 1;
    if (checks === 1) writeFileSync(ref, "{}");
    return Promise.resolve(checks > 1);
  };

  const held = await untilEvent(check, [dir], 30_000);

  expect({ held, checks }).toEqual({ held: true, checks: 2 });
}, 30_000);
