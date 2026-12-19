import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FapSpec } from "../src/driver-kit/fap-spec.ts";
import { ROUNDTRIP_CLAUSES, runRoundTrip } from "../src/conformance/roundtrip.ts";
import { readTranscript } from "../src/conformance/roundtrip-transcript.ts";
import { buildTranscript, transcriptFile } from "./support/acp-transcript.ts";
import { testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The round trip on each ACP version (plan 7.3): the ACP stand-in attached through the generic wire, served
// out again through `cli.ts acp`, gives a client the frames the agent sent and the agent the
// frames the client sent, for every variant, block and capability path of the pinned schema.

const CLI = join(import.meta.dir, "..", "cli.ts");
const FAKE_ACP = join(import.meta.dir, "support", "fake-acp.ts");

const SPEC: FapSpec = {
  fap: 1,
  id: "acp-trip",
  label: "The round trip's ACP stand-in",
  wire: "acp",
  command: [FAKE_ACP],
  acp: { versions: [1, 2], presets: { "full-access": {} } },
};

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

for (const version of ["v1", "v2"] as const) {
  test(`the committed ${version} transcript is the one the pinned schema gives`, async () => {
    expect(JSON.parse(readFileSync(transcriptFile(version), "utf8"))).toEqual(
      await buildTranscript(version),
    );
  });

  test(`every round-trip clause passes on ${version}, and the kit lists exactly the clauses it ran`, async () => {
    const results = await runRoundTrip({
      spec: SPEC,
      binary: FAKE_ACP,
      transcript: readTranscript(transcriptFile(version)),
      face: [process.execPath, CLI],
      surface: `acp-${version}`,
      state_dir: join(rig.base, "trip", version),
      env: testEnv(rig),
    });
    expect(results.filter((result) => result.verdict !== "pass")).toEqual([]);
    expect(results.map((result) => result.clause)).toEqual([...ROUNDTRIP_CLAUSES]);
  }, 240_000);
}
