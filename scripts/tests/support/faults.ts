import { MessageChannel } from "node:worker_threads";
import { writeFileSync } from "node:fs";
import * as tail from "../../src/core/disk/tail.ts";
import { mock } from "bun:test";
import * as keys from "../../src/core/receipts/idempotency.ts";
import * as receipts from "../../src/core/receipts/receipts.ts";
import * as send from "../../src/core/calls/send.ts";
import { waitForFile } from "../../src/core/disk/files.ts";
import { noticedWatching } from "./notices.ts";

if (process.env["FAIL_REMEMBER"] === "1") {
  void mock.module("../../src/core/receipts/idempotency.ts", () => ({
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
  void mock.module("../../src/core/calls/send.ts", () => ({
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
  void mock.module("../../src/core/receipts/receipts.ts", () => ({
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
  // NO_RESCAN: a wait wakes only on the change notice its test sends (SIGUSR2, once the change is
  // made), never on the periodic rescan or a platform watch that may not be armed yet.
  const noticed = noticedWatching();

  void mock.module("../../src/core/disk/tail.ts", () => ({
    ...tail,
    watchPaths: (...args: Parameters<typeof watch>) => {
      const [paths, rescan_ms] = args;
      // A signal listener alone does not keep Bun 1.5 alive. Mirror the real watch's
      // lifetime with a referenced port. Only SIGUSR2 delivers a change; no timer rescans.
      const channel = process.env["NO_RESCAN"] ? new MessageChannel() : undefined;
      const notify = () => channel?.port2.postMessage(null);
      if (channel) {
        channel.port1.on("message", noticed.notice);
        channel.port1.ref();
        process.on("SIGUSR2", notify);
      }
      const changes = channel ? watch(paths, rescan_ms, noticed.watching) : watch(...args);
      return {
        ...changes,
        close: () => {
          if (channel) {
            process.off("SIGUSR2", notify);
            channel.port1.close();
            channel.port2.close();
          }
          changes.close();
        },
        next: () => {
          writeFileSync(waiting, "");
          return changes.next();
        },
      };
    },
  }));
}
