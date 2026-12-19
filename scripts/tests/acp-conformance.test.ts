import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ACP_CLAUSES, runConformance, specFactory } from "../conformance.ts";
import { CLAUSES, SURFACE_CLAUSES } from "../src/conformance/clause.ts";
import type { FapSpec } from "../src/driver-kit/fap-spec.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The generic ACP wire on v1 against a stand-in that knows only ACP: every clause of the kit
// (C01 to C20), steer through the steering extension included.

const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");

const SPEC: FapSpec = {
  fap: 1,
  id: "acp-echo",
  label: "An ACP stand-in",
  wire: "acp",
  command: [FAKE_ACP],
  acp: {
    presets: {
      "full-access": {},
      "accept-edits": { mode: "acceptEdits" },
      "read-only": { mode: "plan" },
    },
  },
};

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

// The kit's clauses and the ACP wire's run as separate tests per surface, each its own budget: one
// run of all of them took 62 to 159 s on a loaded box, too close to one limit. The wire's group
// starts a stand-in per capability field (A03) and took 115 s alone on an idle 14-core box, so each
// group has 360 s.
const GROUPS = {
  "the kit's clauses (C01 to C20)": [...CLAUSES, ...SURFACE_CLAUSES],
  "the ACP wire's clauses": [...ACP_CLAUSES],
} as const;

for (const surface of ["acp-v1", "acp-v2"] as const)
  for (const [group, clauses] of Object.entries(GROUPS))
    test(`an agent that only speaks ACP fails none of ${group} on ${surface}`, async () => {
      const specs = join(rig.base, "kit-specs");
      mkdirSync(specs, { recursive: true });
      writeFileSync(join(specs, "acp-echo.json"), JSON.stringify(SPEC));
      const results = await runConformance(specFactory(SPEC), {
        binary: FAKE_ACP,
        surface,
        clauses,
        state_dir: join(rig.base, "kit", surface),
        env: {
          FAP_DRIVERS_PATH: specs,
          FAKE_ACP: JSON.stringify({
            caps:
              surface === "acp-v2"
                ? { session: { fork: {} } }
                : { loadSession: true, sessionCapabilities: { resume: {}, close: {}, fork: {} } },
            meta: { steering: { supported: true } },
          }),
        },
      });
      expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
    }, 360_000);
