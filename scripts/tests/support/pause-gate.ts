import { writeFileSync } from "node:fs";
import { join } from "node:path";

// The pause a create makes inside its writes window (after the writes check, before its record is
// saved), for the cross-process race test: the paused driver's prepare runs there. Each paused
// create leaves a file named by its pid in PAUSE_DIR, so the test sees who sits in the window, and
// waits until this process is released (create-at-go.ts releases it on its second stdin line).

export const PAUSE_DIR = "FAP_DRIVERS_TEST_PAUSE_DIR";

const released = Promise.withResolvers<void>();

export const release = (): void => {
  released.resolve();
};

export const pauseInWindow = async (): Promise<void> => {
  const dir = process.env[PAUSE_DIR];
  if (dir !== undefined) writeFileSync(join(dir, String(process.pid)), "");
  await released.promise;
};
