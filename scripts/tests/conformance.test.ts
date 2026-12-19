import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUSES, driverFolder, runConformance, type ClauseResult } from "../conformance.ts";
import { openBench, type Bench, type KitOptions } from "../src/conformance/bench.ts";
import { WAIT_MS } from "../src/conformance/waits.ts";
import { expectOk, type Judged } from "../src/conformance/clause.ts";
import { first } from "../src/conformance/session.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { readLock } from "../src/core/process/lock.ts";
import { turnFiles } from "../src/core/thread-store/turns.ts";
import type { DriverFactory } from "../src/driver-kit/contract.ts";
import { kit } from "../src/driver-kit/kit.ts";
import {
  driver,
  driverForgetful,
  driverOnArgv,
  driverOnArgvDeclared,
  driverRpc,
} from "./support/echo-driver.ts";
import { safeSignal } from "./support/safe-signal.ts";

const ECHO = join(import.meta.dir, "support", "echo-driver.ts");
const FAKE = join(import.meta.dir, "support", "fake-echo.ts");
// Fifteen clauses, each starting several runners and harness processes.
const RUN_MS = 240_000;

let base: string;
const opened: Bench[] = [];

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-conformance-test-"));
});

afterEach(async () => {
  const dir = base;
  for (const bench of opened.splice(0)) await bench.close();
  rmSync(dir, { recursive: true, force: true });
});

const echoBench = (
  part: string,
  setup: Parameters<typeof openBench>[3],
  extra: Partial<KitOptions> = {},
): Bench => {
  const options: KitOptions = {
    binary: FAKE,
    state_dir: join(base, part),
    env: { FAP_DRIVERS_PATH: driverFolder(ECHO, "driver", join(base, part, "drivers")) },
    ...extra,
  };
  const bench = openBench(join(base, part), "echo", options, setup);
  opened.push(bench);
  return bench;
};

const run = (name: string, factory: DriverFactory): Promise<ClauseResult[]> =>
  runConformance(factory, {
    binary: FAKE,
    state_dir: join(base, "state"),
    env: { FAP_DRIVERS_PATH: driverFolder(ECHO, name, join(base, "drivers")) },
  });

// C01 alone, through the kit's own bench, so the argv rule is judged without the other clauses.
const firstClause = async (name: string, factory: DriverFactory): Promise<Judged> => {
  const made = factory(kit);
  const bench = openBench(join(base, name), made.id, {
    binary: FAKE,
    state_dir: join(base, name),
    env: { FAP_DRIVERS_PATH: driverFolder(ECHO, name, join(base, name, "drivers")) },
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

// A holder that reaches no recovery step stalls at the bound, whether it is silent or keeps
// writing the same answer into its log (as a relay poll that reads `running` again does).
for (const repeating of [false, true]) {
  test(`a result waits on a holder that ${repeating ? "repeats itself" : "is silent"} only up to its bound`, async () => {
    const bench = echoBench(`stall-${String(repeating)}`, { modes: ["hold"] }, { wait_ms: 1_000 });
    const created = await bench.client.thread_create({ harness: "echo", prompt: "stalled" });
    const thread = expectOk(created, "thread_create").thread.thread;
    expect(await waitForFile(bench.held, WAIT_MS)).toBe(true);
    const runner = (await readLock(bench.dir(thread)))?.pid;
    if (runner === undefined) throw new Error("the held turn has no runner");
    safeSignal(runner, "SIGSTOP");
    bench.release();
    const raw = turnFiles(bench.dir(thread), TurnId("t0001")).raw;
    const poll = repeating
      ? setInterval(() => appendFileSync(raw, '{"state":"running"}\n'), 50)
      : undefined;

    const outcome = await bench
      .result(thread, "t0001")
      .then(
        (result) => result?.status ?? "no result",
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
      .finally(() => clearInterval(poll));

    expect(outcome).toContain("t0001 has no result");
    expect(outcome).toContain("for 1000 ms");
    // The failure names what held the thread: its runner, stopped but alive, inside the turn.
    expect(outcome).toContain(`runner pid ${runner} (running), turn t0001`);
    expect(outcome).toContain("t0001 claimed");
  });
}

test(
  "a driver that drops the session ref fails exactly the resume clause",
  async () => {
    const results = await run("driverForgetful", driverForgetful);

    expect(having(results, "fail").map((result) => result.clause)).toEqual(["C03-RESUME"]);
  },
  RUN_MS,
);
