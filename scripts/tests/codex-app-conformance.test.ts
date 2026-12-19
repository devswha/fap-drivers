import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runConformance,
  SURFACE_CLAUSES,
  type ClauseResult,
  type KitOptions,
} from "../conformance.ts";
import { driver } from "../src/drivers/codex.ts";

const FAKE = join(import.meta.dir, "support", "fake-codex-app-server.ts");
const SOCKET = "{home}/app-server-control/app-server-control.sock";
// Twenty clauses, each starting several runners and harness processes.
const RUN_MS = 400_000;

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), "codex-app-conformance-"));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const run = (options: Partial<KitOptions>): Promise<ClauseResult[]> =>
  runConformance(driver, { binary: FAKE, state_dir: join(base, "state"), ...options });

const verdicts = (results: readonly ClauseResult[], wanted: ClauseResult["verdict"]) =>
  results.filter((result) => result.verdict === wanted);

const required = ["C07-STEER", ...SURFACE_CLAUSES];

test(
  "app-server-own fails no clause, and passes steer and every surface clause",
  async () => {
    const results = await run({ surface: "app-server-own" });

    expect(verdicts(results, "fail")).toEqual([]);
    expect(
      results.filter((result) => required.includes(result.clause)).map((result) => result.verdict),
    ).toEqual(required.map(() => "pass"));
  },
  RUN_MS,
);

test(
  "app-server, against a server each bench starts, fails no clause and passes steer and every surface clause",
  async () => {
    const results = await run({
      surface: "app-server",
      server: {
        argv: [FAKE, "--listen", `unix://${SOCKET}`],
        env: { CODEX_HOME: "{home}" },
        ready: SOCKET,
      },
    });

    expect(verdicts(results, "fail")).toEqual([]);
    expect(
      results.filter((result) => required.includes(result.clause)).map((result) => result.verdict),
    ).toEqual(required.map(() => "pass"));
  },
  RUN_MS,
);
