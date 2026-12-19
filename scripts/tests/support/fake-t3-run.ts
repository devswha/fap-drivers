import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseFacts, type Fact } from "../../src/conformance/protocol.ts";
import { waitForFile } from "../../src/core/disk/files.ts";

// Starts fake-t3-server.ts for a test, as the conformance bench does, and ends it on stop: the
// server is ready once it has written the runtime record T3's CLI reads.

export const FAKE_T3_CLI = join(import.meta.dir, "fake-t3-cli.ts");
const SERVER = join(import.meta.dir, "fake-t3-server.ts");

export type Served = {
  readonly home: string;
  readonly env: Record<string, string>;
  readonly facts: () => Fact[];
  readonly stop: () => Promise<void>;
};

export const serveT3 = async (
  base: string,
  extra: Record<string, string> = {},
): Promise<Served> => {
  const home = join(base, "t3");
  const record = join(base, "facts.ndjson");
  const env = { T3CODE_HOME: home, HARNESS_KIT_RECORD: record, ...extra };
  const child = Bun.spawn([process.execPath, SERVER], {
    env: { ...process.env, ...env },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
  if (!(await waitForFile(join(home, "userdata", "server-runtime.json"), 30_000))) {
    child.kill("SIGKILL");
    throw new Error("the T3 Code stand-in never wrote its runtime record");
  }
  return {
    home,
    env,
    facts: () => (existsSync(record) ? parseFacts(readFileSync(record, "utf8")) : []),
    stop: async () => {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
};
