import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { waitForFile } from "../src/core/files.ts";
import { ok, quiet, testEnv, WAIT_MS } from "./support/client.ts";
import { FAKE_OMO, standInOmo } from "./support/omo-stand-in.ts";
import { makeRig } from "./support/rig.ts";

const device = "00000000000040008000000000000002";
for (const interrupted of [true, false]) {
  test(`interrupt ${interrupted} answers with the transcript still held`, async () => {
    const rig = makeRig();
    const release = join(rig.base, "read-release");
    const held = waitForFile(`${release}.held`, WAIT_MS);
    const omo = standInOmo(rig, "remote interrupt", interrupted, {
      stdout: JSON.stringify({ kind: "ok", interrupted }),
      code: 0,
    });
    // The fake relay's switch is this process's own, so the client never hands it over.
    rig.set("FAKE_RELAY_HOLD_READ", release);
    const client = connect({
      env: { ...testEnv(rig), OMO_HARNESS_RELAY_POLL_MS: "0" },
      home: rig.base,
      bins: { omo },
    });
    const { thread } = ok(
      await client.device(device).thread_create({ harness: "omo", prompt: "hold" }),
    ).thread;
    try {
      expect(await held).toBe(true);
      const stopped = await client.thread_interrupt({ thread });
      expect(stopped).toMatchObject({ kind: "ok", interrupted });
      expect(ok(await client.thread_read({ thread })).turn?.status).toBe(
        interrupted ? "interrupted" : "running",
      );
    } finally {
      writeFileSync(release, "");
      await quiet(client, thread);
      rig.dispose();
    }
  }, 45_000);
}

for (const closed of ["declined", "lost"] as const) {
  test(`force close with ${closed} answer reports only confirmed stops`, async () => {
    const rig = makeRig();
    rig.hold();
    const held = waitForFile(rig.held, WAIT_MS);
    const omo = standInOmo(
      rig,
      "remote close",
      closed === "lost",
      closed === "lost"
        ? { code: 255 }
        : { code: 0, stdout: '{"kind":"ok","closed":false,"reason":"not_live"}' },
    );
    if (closed === "declined")
      writeFileSync(
        omo,
        `#!/bin/sh\ncase "$*" in *"remote interrupt"*) echo '{"kind":"ok","interrupted":false}';exit 0;; *"remote close"*) echo '{"kind":"ok","closed":false,"reason":"not_live"}';exit 0;; esac\nexec "${FAKE_OMO}" "$@"\n`,
      );
    const client = connect({
      env: { ...testEnv(rig), OMO_HARNESS_RELAY_POLL_MS: "0" },
      home: rig.base,
      bins: { omo },
    });
    const { thread } = ok(
      await client.device(device).thread_create({ harness: "omo", prompt: "hold" }),
    ).thread;
    try {
      expect(await held).toBe(true);
      const result = await client.thread_close({ thread, force: true });
      if (result.kind !== "error") throw new Error("expected a close refusal");
      if (closed === "declined") {
        expect(result.error.details?.["partial"]).not.toBe(true);
        expect(result.error.details?.["canceled_turns"] ?? []).toEqual([]);
        expect(ok(await client.thread_read({ thread })).turn?.status).toBe("running");
      } else {
        expect(result.error.details).toMatchObject({
          partial: true,
          reason: "delivery_unknown",
          canceled_turns: ["t0001"],
        });
        expect(result.error.message).not.toContain("thread is open");
        expect(result.error.next_action).not.toMatch(/send to it|close it again/);
      }
    } finally {
      rig.release();
      await quiet(client, thread);
      rig.dispose();
    }
  }, 45_000);
}
