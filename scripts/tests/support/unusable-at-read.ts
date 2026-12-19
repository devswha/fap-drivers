import { mock } from "bun:test";
import { rmSync } from "node:fs";
import * as input from "../../src/core/turn-runner/runner-input.ts";

// Preloaded into a runner (FAKE_HC_BG_PRELOAD): the certificate file its handed SSL_CERT_FILE
// names is removed the moment the runner has read its handed values, so every turn it runs after
// that finds the path unusable, however the runner and the host are scheduled. The runner's own
// children are started without this preload.
delete process.env["BUN_OPTIONS"];
const read = input.runnerInput;
void mock.module("../../src/core/turn-runner/runner-input.ts", () => ({
  ...input,
  runnerInput: async (args: readonly string[]) => {
    const taken = await read(args);
    const cert = taken.options.handed?.["SSL_CERT_FILE"];
    if (cert !== undefined) rmSync(cert, { force: true });
    return taken;
  },
}));
