import { expect, test } from "bun:test";
import { chmodSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { driverFolder } from "../conformance.ts";
import { connect } from "../sdk.ts";
import { isRecord } from "../src/core/files.ts";
import { ok, testEnv } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";

const surface = join(import.meta.dir, "support", "echo-surfaces.ts");

test("a typed refusal after the receiver copied never releases the fork or advises another", async () => {
  const rig = makeRig();
  const reach = makeReach(rig, "ssh");
  const client = reach.client({
    OMO_HARNESS_DRIVERS: driverFolder(surface, "driver", join(rig.base, "surfaces")),
    ECHO_T_FORK_THROW: "not_found",
  });
  const far = client.device("peer");
  try {
    const source = ok(await far.thread_create({ harness: "echo-t", name: "source" }));
    const params = {
      harness: "echo-t",
      fork_from: source.thread.thread,
      name: "copy",
      idempotency_key: "k",
    };
    for (const result of [
      await far.thread_create(params),
      await client.thread_read({ thread: "copy" }),
      await far.thread_create(params),
    ]) {
      expect(result).toMatchObject({
        kind: "error",
        error: { next_action: expect.stringMatching(/do not fork again/i) },
      });
    }
    const facts = readFileSync(join(rig.base, "fake.ndjson"), "utf8").split("\n");
    expect(facts.filter((line) => line.includes('"kind":"fork"'))).toHaveLength(1);
  } finally {
    rig.dispose();
  }
});

test("confirmed copy without a local thread reports its copy id and a persistence warning", async () => {
  const rig = makeRig();
  const drafts = join(rig.base, "state", "threads");
  // The fake's switch is this process's own, so the client never hands it over.
  rig.set("ECHO_T_BLOCK_DRAFT", drafts);
  const client = connect({
    home: rig.base,
    env: {
      ...testEnv(rig),
      OMO_HARNESS_DRIVERS: driverFolder(surface, "driver", join(rig.base, "surfaces")),
    },
  });
  try {
    const source = ok(await client.thread_create({ harness: "echo-t" }));
    const result = await client.thread_create({
      harness: "echo-t",
      fork_from: source.thread.thread,
      idempotency_key: "k",
    });
    const fact: unknown = JSON.parse(
      readFileSync(join(rig.base, "fake.ndjson"), "utf8").trim().split("\n").at(-1) ?? "{}",
    );
    if (!isRecord(fact) || typeof fact["copy"] !== "string")
      throw new Error("missing receiver copy");
    expect(result).toMatchObject({
      kind: "error",
      error: {
        next_action: expect.stringMatching(/do not fork again/i),
        details: { copy: fact["copy"], partial: true, warning: expect.any(String) },
      },
    });
    expect(ok(await client.thread_list()).threads.map((t) => t.thread)).toEqual([
      source.thread.thread,
    ]);
  } finally {
    for (const dir of readdirSync(drafts)) chmodSync(join(drafts, dir), 0o755);
    rig.dispose();
  }
});
