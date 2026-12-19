import { writeFileSync } from "node:fs";
import * as tail from "../../src/core/tail.ts";
import { mock } from "bun:test";
import * as keys from "../../src/core/idempotency.ts";
import * as receipts from "../../src/core/receipts.ts";
import * as send from "../../src/core/send.ts";
import { waitForFile } from "../../src/core/files.ts";

if (process.env["FAIL_REMEMBER"] === "1") {
  void mock.module("../../src/core/idempotency.ts", () => ({
    ...keys,
    remember: () => {
      throw new Error("injected key failure");
    },
  }));
}
// A create whose first prompt cannot be queued withdraws after its record named the thread: it
// removes the thread folder and gives its key back. (A failed key-index write is answered with a
// warning instead, and the thread stays.)
if (process.env["FAIL_DELIVER"] === "1") {
  void mock.module("../../src/core/send.ts", () => ({
    ...send,
    deliver: () => {
      throw new Error("injected delivery failure");
    },
  }));
}
if (process.env["EXPIRED_DEADLINE"] === "1") {
  const deadline = receipts.steerDeadline;
  const start = Date.now() - 20_000;
  let begun = false;
  void mock.module("../../src/core/receipts.ts", () => ({
    ...receipts,
    steerDeadline: () =>
      deadline({
        now: () => {
          if (begun) return Date.now();
          begun = true;
          return start;
        },
        waitFor: waitForFile,
      }),
  }));
}

const waiting = process.env["WAIT_WITNESS"];
if (waiting) {
  const watch = tail.watchPaths;
  void mock.module("../../src/core/tail.ts", () => ({
    ...tail,
    watchPaths: (...args: Parameters<typeof watch>) => {
      // NO_RESCAN: only a real change wakes a wait, never the periodic rescan.
      const [paths, , watching] = args;
      const changes = process.env["NO_RESCAN"]
        ? watch(paths, 2_147_483_647, watching)
        : watch(...args);
      return {
        ...changes,
        next: () => {
          writeFileSync(waiting, "");
          return changes.next();
        },
      };
    },
  }));
}
