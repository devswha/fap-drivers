import { rename, writeFile } from "node:fs/promises";
import { waitForFile } from "../../src/core/disk/files.ts";
import { runThread } from "../../src/core/turn-runner/runner.ts";

// A runner a test starts itself, holding a barrier between its lock's release and its last look
// at the queue: it publishes its pid in `<gate>.released` (renamed into place, so a reader never
// sees it half written), then waits for `<gate>`.
const [threadDir, gate] = process.argv.slice(2);
if (threadDir === undefined || gate === undefined) {
  throw new TypeError("usage: gated-runner.ts <thread dir> <gate>");
}
await runThread(threadDir, {
  after_release: async () => {
    await writeFile(`${gate}.draft`, String(process.pid));
    await rename(`${gate}.draft`, `${gate}.released`);
    await waitForFile(gate, 120_000);
  },
});
