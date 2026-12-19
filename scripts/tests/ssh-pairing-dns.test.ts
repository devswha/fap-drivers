import { expect, test } from "bun:test";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";
// thread_list requires a reach. Its refusal tells apart proven relay-only placement
// from a failed identity probe that cannot say whether the target host exists.
for (const [failed, reason] of [
  ["bastion.invalid", "device_ambiguous"],
  ["station", "relay_only"],
] as const)
  test(`SSH pairing: DNS miss for ${failed} is ${reason}`, async () => {
    const rig = makeRig();
    try {
      const reach = makeReach(rig, "ssh");
      reach.program(
        "omo",
        `echo '[{"id":"00000000000040008000000000000002","name":"station","online":true}]'`,
      );
      const PATH = reach.program(
        "ssh",
        `echo 'ssh: Could not resolve hostname ${failed}: Name or service not known' >&2; exit 255`,
      );
      const client = connect({
        home: rig.base,
        env: { ...reach.env, PATH },
        bins: { omo: join(rig.base, "omo-bin", "omo") },
      });
      expect(await client.device("station").thread_list()).toMatchObject({
        kind: "error",
        error: {
          code: reason === "relay_only" ? "device_unavailable" : "ambiguous_target",
          details: { reason },
        },
      });
    } finally {
      rig.dispose();
    }
  });
