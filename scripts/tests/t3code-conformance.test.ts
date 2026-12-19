import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runConformance, SURFACE_CLAUSES, type ClauseResult } from "../conformance.ts";
import { driver } from "../src/drivers/t3code.ts";

const CLI = join(import.meta.dir, "support", "fake-t3-cli.ts");
const SERVER = join(import.meta.dir, "support", "fake-t3-server.ts");
// Twenty clauses, each starting several runners against the bench's own server.
const RUN_MS = 400_000;

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), "t3code-conformance-"));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const verdict = (results: readonly ClauseResult[], clause: string) =>
  results.find((result) => result.clause === clause)?.verdict;

test(
  "mcp, against a T3 Code stand-in each bench starts, fails no clause and claims what it offers",
  async () => {
    const results = await runConformance(driver, {
      binary: CLI,
      state_dir: join(base, "state"),
      surface: "mcp",
      // A reasoning level needs a named model; T3's own default is its choice.
      create: { model: "claudeAgent/claude-haiku-5-5" },
      server: {
        argv: [SERVER],
        env: { T3CODE_HOME: "{home}" },
        ready: "{home}/userdata/server-runtime.json",
      },
    });

    expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
    const passing = [
      "C07-STEER",
      "C13-LOST",
      ...SURFACE_CLAUSES.filter((each) => each !== "C17-APPROVE"),
    ];
    expect(passing.map((clause) => verdict(results, clause))).toEqual(passing.map(() => "pass"));
    // T3 reports no usage, and a permission approval cannot be answered over MCP.
    expect([verdict(results, "C10-USAGE"), verdict(results, "C17-APPROVE")]).toEqual([
      "not_claimed",
      "not_claimed",
    ]);
  },
  RUN_MS,
);
