import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUSES, driverFolder, runConformance, type ClauseResult } from "../conformance.ts";
import { openBench } from "../src/conformance/bench.ts";
import type { Judged } from "../src/conformance/clause.ts";
import { first } from "../src/conformance/session.ts";
import type { DriverFactory } from "../src/driver/contract.ts";
import { kit } from "../src/driver/kit.ts";
import {
  driver,
  driverForgetful,
  driverOnArgv,
  driverOnArgvDeclared,
  driverRpc,
} from "./support/echo-driver.ts";

const ECHO = join(import.meta.dir, "support", "echo-driver.ts");
const FAKE = join(import.meta.dir, "support", "fake-echo.ts");
// Fifteen clauses, each starting several runners and harness processes.
const RUN_MS = 240_000;

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-conformance-test-"));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const run = (name: string, factory: DriverFactory): Promise<ClauseResult[]> =>
  runConformance(factory, {
    binary: FAKE,
    state_dir: join(base, "state"),
    env: { OMO_HARNESS_DRIVERS: driverFolder(ECHO, name, join(base, "drivers")) },
  });

// C01 alone, through the kit's own bench, so the argv rule is judged without the other clauses.
const firstClause = async (name: string, factory: DriverFactory): Promise<Judged> => {
  const made = factory(kit);
  const bench = openBench(join(base, name), made.id, {
    binary: FAKE,
    state_dir: join(base, name),
    env: { OMO_HARNESS_DRIVERS: driverFolder(ECHO, name, join(base, name, "drivers")) },
  });
  try {
    return await first({ driver: made, bench: () => bench });
  } finally {
    await bench.close();
  }
};

const having = (results: readonly ClauseResult[], verdict: ClauseResult["verdict"]) =>
  results.filter((result) => result.verdict === verdict);

test("the clause ids are pinned in this order", () => {
  expect([...CLAUSES]).toEqual([
    "C01-FIRST",
    "C02-REF",
    "C03-RESUME",
    "C04-ERROR",
    "C05-INTERRUPT",
    "C06-FIFO",
    "C07-STEER",
    "C08-LATE",
    "C09-JSON",
    "C10-USAGE",
    "C11-READY",
    "C12-END",
    "C13-LOST",
    "C14-SEQ",
    "C15-ENV",
  ]);
});

test(
  "the echo print driver fails no clause and leaves steer and ready unclaimed",
  async () => {
    const results = await run("driver", driver);

    expect(results.map((result) => result.clause)).toEqual([...CLAUSES]);
    expect(having(results, "fail")).toEqual([]);
    expect(having(results, "not_claimed").map((result) => result.clause)).toEqual([
      "C07-STEER",
      "C08-LATE",
      "C11-READY",
    ]);
  },
  RUN_MS,
);

test("a prompt on argv fails the first clause unless the driver declares message_on_argv", async () => {
  const hidden = await firstClause("driverOnArgv", driverOnArgv);

  const declared = await firstClause("driverOnArgvDeclared", driverOnArgvDeclared);

  expect(hidden).toEqual({ verdict: "fail", detail: "the prompt is on the harness's argv" });
  expect(declared.verdict).toBe("pass");
  expect(declared.detail).toEndWith("the message travels on argv, as the driver declares");
}, 60_000);

test(
  "the echo rpc driver passes every clause",
  async () => {
    const results = await run("driverRpc", driverRpc);

    expect(having(results, "fail")).toEqual([]);
    expect(having(results, "pass")).toHaveLength(CLAUSES.length);
  },
  RUN_MS,
);

test(
  "a driver that drops the session ref fails exactly the resume clause",
  async () => {
    const results = await run("driverForgetful", driverForgetful);

    expect(having(results, "fail").map((result) => result.clause)).toEqual(["C03-RESUME"]);
  },
  RUN_MS,
);
