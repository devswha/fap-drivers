import { afterAll, afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { clientFor, ok, quietAll, WAIT_MS } from "./support/client.ts";
import { makeRig } from "./support/rig.ts";

// A test whose hook timed out never ran its rig's dispose, so that rig's switches stay in this
// process's environment. A hold left by a dead rig points at a release file nobody will ever
// write: the next rig must neither run under it nor put it back when it is disposed (sisyphuslabs/omo-harness-skill#208).

const undisposed = mkdtempSync(join(realpathSync(tmpdir()), "undisposed-rig-"));
const disposals: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const dispose of disposals.splice(0)) await dispose();
});

afterAll(() => {
  rmSync(undisposed, { recursive: true, force: true });
});

test("a rig made after an undisposed one runs its turn, whatever switches that one left", async () => {
  process.env[KIT_ENV.mode] = "hold";
  process.env[KIT_ENV.hold] = join(undisposed, "go");
  const rig = makeRig();
  const client = clientFor(rig);
  disposals.push(async () => {
    try {
      await quietAll(client);
    } finally {
      rig.dispose();
    }
  });
  const made = ok(await client.thread_create({ harness: "echo", prompt: "isolated" }));

  const read = ok(await client.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));

  expect(read.turn).toMatchObject({ status: "success", response: "echo: isolated" });
});

test("the switches an undisposed rig left are gone once the next rig is disposed", () => {
  expect(process.env[KIT_ENV.mode]).toBeUndefined();
  expect(process.env[KIT_ENV.hold]).toBeUndefined();
});

test("the late dispose of a timed-out rig leaves the switches of the rig running now", () => {
  const timedOut = makeRig();
  timedOut.hold();
  const running = makeRig();
  running.hold();
  try {
    timedOut.dispose();

    expect(process.env[KIT_ENV.mode]).toBe("hold");
    expect(process.env[KIT_ENV.hold]).toBe(running.releaseFile);
  } finally {
    running.dispose();
  }
  expect(process.env[KIT_ENV.mode]).toBeUndefined();
});
