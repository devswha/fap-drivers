import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitForFile } from "../src/core/disk/files.ts";
import { RESCAN_MS, type Watching } from "../src/core/disk/tail.ts";
import { WAIT_MS } from "./support/client.ts";
import { settle, virtualClock } from "./support/virtual-clock.ts";

// A file whose change the watch never reports (macOS drops one under load) is found by the core's
// rescan, one RESCAN_MS after the wait began, never only at the end of the wait's budget. The
// watch here reports nothing at all, and the rescan runs on a clock the test moves.

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wait-for-file-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("a file whose watch event is lost is seen at the next rescan, long before the budget ends", async () => {
  const clock = virtualClock();
  const watched: string[] = [];
  const deaf: Watching = {
    ...clock.clock,
    watch: (path) => {
      watched.push(path);
      return { close: () => undefined };
    },
  };
  const file = join(dir, "ready");
  let found: boolean | undefined;
  const waiting = waitForFile(file, WAIT_MS, deaf).then((answer) => {
    found = answer;
  });
  expect(watched).toEqual([dir]);
  writeFileSync(file, "");

  await clock.approach(RESCAN_MS - 1);
  await settle();
  const before = found;
  await clock.advance(1);
  await waiting;

  expect({ before, found }).toEqual({ before: undefined, found: true });
});
