import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driverFolder } from "../conformance.ts";
import { openBench } from "../src/conformance/bench.ts";
import { KIT_ENV } from "../src/conformance/protocol.ts";

// What the kit counts as a harness left running when a clause ends.

const ECHO = join(import.meta.dir, "support", "echo-driver.ts");
const FAKE = join(import.meta.dir, "support", "fake-echo.ts");

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-bench-test-"));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

test("a launch an in-process harness recorded names no harness process left running", async () => {
  const bench = openBench(base, "echo", {
    binary: FAKE,
    state_dir: base,
    env: { OMO_HARNESS_DRIVERS: driverFolder(ECHO, "driver", join(base, "drivers")) },
  });
  const record = join(base, "facts.ndjson");
  const launch = { kind: "launch", argv: ["send"], env_keys: [KIT_ENV.record], session_env: [] };
  // The pid of a process that lives through close: an in-process harness's launch names the
  // runner it answered in, which may still be on its way out when the clause ends.
  appendFileSync(record, `${JSON.stringify({ pid: process.pid, ...launch, in_process: true })}\n`);

  expect(await bench.close()).toBeUndefined();
  appendFileSync(record, `${JSON.stringify({ pid: process.pid, ...launch })}\n`);
  expect(await bench.close()).toBe(`left harness processes running: ${process.pid}`);
});
