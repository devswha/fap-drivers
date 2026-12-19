import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { driverFolder } from "../conformance.ts";
import { openBench, type Bench, type BenchSetup } from "../src/conformance/bench.ts";
import { lost } from "../src/conformance/recovery.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { onSurface } from "../src/driver-kit/surfaces.ts";
import { driverSharedNoRef } from "./support/echo-surfaces.ts";

const ECHO_T = join(import.meta.dir, "support", "echo-surfaces.ts");
const FAKE = join(import.meta.dir, "support", "fake-echo.ts");

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(realpathSync(tmpdir()), "omo-harness-recovery-ref-"));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

// On a shared server a cut turn is collected by resuming the session it ran in, which only a
// persisted session ref names. C13 cuts the runner once that ref is persisted, never before: a
// runner that never persists it is never cut, and the clause says why instead of judging a turn
// no replacement could resume.
test("on a shared server C13 never cuts a runner before its session ref is persisted", async () => {
  const made = driverSharedNoRef(kit);
  const live = made.surfaces?.find((each) => each.id === "live");
  if (live === undefined) throw new Error("the shared fixture has no live surface");
  const options = {
    binary: FAKE,
    state_dir: join(base, "no-ref"),
    surface: "live",
    env: { FAP_DRIVERS_PATH: driverFolder(ECHO_T, "driverSharedNoRef", join(base, "drivers")) },
  };
  const benches: Bench[] = [];
  const open = (part: string, setup?: BenchSetup): Bench => {
    const bench = openBench(join(base, "no-ref", part), made.id, options, setup);
    benches.push(bench);
    return bench;
  };
  try {
    const judged = await lost({ driver: onSurface(made, live), surface: live, bench: open }).then(
      (verdict) => verdict,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    expect(judged).toBe("the held turn's session ref was never persisted");
  } finally {
    await Promise.all(benches.map((bench) => bench.close()));
  }
}, 120_000);
