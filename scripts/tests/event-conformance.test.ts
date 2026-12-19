import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { driverFolder, EVENT_CLAUSES, runConformance, specFactory } from "../conformance.ts";
import { EVENT_CHECKS, NOT_BUILT } from "../src/conformance/events.ts";
import type { FapSpec } from "../src/driver/fap-spec.ts";
import { driverRpcAsks } from "./support/echo-driver.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The event clauses E01 to E27 (src/conformance/events.ts): every one is either built and runs,
// or names why it does not; the built ones pass against a harness that asks for approvals, and the
// ACP ones against the ACP stand-in.

const FAKE_ECHO = join(import.meta.dir, "support", "fake-echo.ts");
const ECHO_DRIVER = join(import.meta.dir, "support", "echo-driver.ts");
const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

test("every event clause is either built or names why it is not", () => {
  for (const clause of EVENT_CLAUSES) {
    const built = EVENT_CHECKS[clause] !== undefined;
    const reason = NOT_BUILT[clause];
    expect({ clause, built, reason: reason !== undefined }).toEqual({
      clause,
      built,
      reason: !built,
    });
  }
});

test("the page's checklist lists every clause, and says yes exactly for the built ones", () => {
  const page = readFileSync(
    join(import.meta.dir, "..", "..", "references", "fap-events.md"),
    "utf8",
  );
  const rows = page
    .split("\n")
    .filter((line) => /^\| E\d\d-/.test(line))
    .map((line) => line.split("|").map((cell) => cell.trim()));
  expect(rows.map((cells) => cells[1])).toEqual([...EVENT_CLAUSES]);
  const runs = rows.map((cells) => ({ clause: cells[1], built: cells[3]?.startsWith("yes") }));
  expect(runs).toEqual(
    EVENT_CLAUSES.map((clause) => ({ clause, built: EVENT_CHECKS[clause] !== undefined })),
  );
});

test("a harness that asks for approvals passes every built event clause", async () => {
  const results = await runConformance(driverRpcAsks, {
    binary: FAKE_ECHO,
    state_dir: join(rig.base, "kit"),
    env: { OMO_HARNESS_DRIVERS: driverFolder(ECHO_DRIVER, "driverRpcAsks", join(rig.base, "d")) },
    events: true,
    clauses: [...EVENT_CLAUSES],
  });
  const acpOnly = new Set(["E09-REPLAY", "E21-ACP"]);
  const judged = results.map(({ clause, verdict }) => ({ clause, verdict }));
  expect(judged).toEqual(
    EVENT_CLAUSES.map((clause) => ({
      clause,
      verdict:
        EVENT_CHECKS[clause] === undefined
          ? "not_built"
          : acpOnly.has(clause)
            ? "not_claimed"
            : "pass",
    })),
  );
  const notBuilt = results.filter((result) => result.verdict === "not_built");
  expect(notBuilt.every((result) => result.detail.startsWith("spec only, #188: "))).toBe(true);
}, 300_000);

test("an ACP agent passes the event clauses only an ACP agent can", async () => {
  const spec: FapSpec = {
    fap: 1,
    id: "acp-echo",
    label: "An ACP stand-in",
    wire: "acp",
    command: [FAKE_ACP],
    acp: { presets: { "full-access": {} } },
  };
  const specs = join(rig.base, "specs");
  mkdirSync(specs, { recursive: true });
  writeFileSync(join(specs, "acp-echo.json"), JSON.stringify(spec));
  const results = await runConformance(specFactory(spec), {
    binary: FAKE_ACP,
    surface: "acp-v1",
    state_dir: join(rig.base, "acp"),
    env: {
      OMO_HARNESS_DRIVERS: specs,
      FAKE_ACP: JSON.stringify({
        caps: { loadSession: true, sessionCapabilities: { resume: {} } },
      }),
    },
    events: true,
    clauses: ["E09-REPLAY", "E21-ACP"],
  });
  expect(results.map(({ clause, verdict, detail }) => ({ clause, verdict, detail }))).toEqual([
    { clause: "E09-REPLAY", verdict: "pass", detail: expect.any(String) },
    { clause: "E21-ACP", verdict: "pass", detail: expect.any(String) },
  ]);
}, 300_000);
