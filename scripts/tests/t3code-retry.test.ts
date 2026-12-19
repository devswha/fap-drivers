import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "../src/drivers/t3code/connect.ts";
import { systemSeams } from "../src/drivers/t3code/seams.ts";
import { startTurn } from "../src/drivers/t3code/start.ts";
import { FAKE_T3_CLI, serveT3, type Served } from "./support/fake-t3-run.ts";

let base: string;
let served: Served | undefined;

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), "t3code-retry-"));
});

afterEach(async () => {
  await served?.stop();
  served = undefined;
  rmSync(base, { recursive: true, force: true });
});

test("a launch whose answer is lost is sent once more as the same write: one thread, one message", async () => {
  const fault = join(base, "drop-once");
  writeFileSync(fault, "");
  served = await serveT3(base, { FAKE_T3_DROP_ONCE: fault });
  const env = { ...process.env, ...served.env };
  const stateDir = join(base, "state");
  const { session } = await connect(systemSeams, { t3: FAKE_T3_CLI, env, home: base, stateDir });

  const reply = await startTurn(
    session,
    {
      thread: "01a23100-0000-7000-8000-000000000001",
      turn: "t0001",
      title: "fap t3code retry",
      cwd: base,
      model: "claudeAgent/claude-haiku-5-5",
      runtimeMode: "full-access",
      message: "retry probe",
    },
    { stateDir, env: {} },
  );

  const facts = served.facts();
  expect(existsSync(fault)).toBe(false);
  expect(facts.filter((fact) => fact.kind === "stdin" && fact.text === "retry probe")).toHaveLength(
    1,
  );
  expect(
    facts
      .filter((fact) => fact.kind === "settings")
      .map((fact) => (fact.kind === "settings" ? fact.turn : "")),
  ).toEqual([reply.runId]);
});
