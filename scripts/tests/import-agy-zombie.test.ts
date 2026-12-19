import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importAgy, type ImportReport } from "../src/core/create/import-agy.ts";
import { makeZombie } from "./support/zombie.ts";
import { safeSignal } from "./support/safe-signal.ts";

// The importer judges a source thread's omo-agy runner by the process table, with no injected
// liveness: a runner killed and never reaped answers signal 0 yet runs nothing, so its thread
// moves; a live runner keeps its thread where it is.

const FIXTURE = join(import.meta.dir, "fixtures", "agy-store");
const FAKE_AGY = join(import.meta.dir, "support", "fake-agy.ts");
// The fixture thread whose runner lock names a pid and whose one turn is claimed, not finished.
const RUNNING = "01a20000-0000-7000-8000-0000000000a3";

let dir: string;
let from: string;

beforeEach(() => {
  dir = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-import-zombie-"));
  from = join(dir, "omo-agy");
  cpSync(FIXTURE, from, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const runnerIs = (pid: number): void => {
  const path = join(from, "threads", RUNNING, "runner.json");
  const lock: Record<string, unknown> = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...lock, pid }));
};

const dryRun = async (): Promise<ImportReport["outcomes"][number]["kind"] | undefined> => {
  const report = await importAgy({
    from,
    to: join(dir, "state"),
    binary: FAKE_AGY,
    dry_run: true,
  });
  return report.outcomes.find((outcome) => outcome.thread === RUNNING)?.kind;
};

const signalable = (pid: number): boolean => {
  try {
    safeSignal(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a dry run moves a thread whose pid-only runner is an unreaped zombie", async () => {
  const zombie = await makeZombie(dir);
  try {
    // Unreaped, so a check by pid alone would still take it for a live runner.
    expect(signalable(zombie.pid)).toBe(true);
    runnerIs(zombie.pid);

    expect(await dryRun()).toBe("would_import");
  } finally {
    zombie.dispose();
  }
}, 30_000);

test("a dry run refuses a thread whose pid-only runner is alive", async () => {
  runnerIs(process.pid);

  expect(await dryRun()).toBe("refused");
});
