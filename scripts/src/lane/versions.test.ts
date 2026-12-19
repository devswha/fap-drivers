import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Harness } from "../../sdk.ts";
import { clientFor, quietAll } from "../../tests/support/client.ts";
import { makeRig, type Rig } from "../../tests/support/rig.ts";

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

test("a spec_ref that holds no commit id is refused, not reported as no skew (QA-HARNESS-18)", async () => {
  expect(await client.lane_versions({ spec_ref: "not-a-sha" })).toMatchObject({
    kind: "error",
    error: { code: "invalid_arguments" },
  });
  expect(await client.lane_versions({})).toMatchObject({
    kind: "ok",
    spec_ref: "unknown",
    version_skew: false,
  });
});
