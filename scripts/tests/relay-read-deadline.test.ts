import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { heldFile } from "../src/conformance/protocol.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { relayCall } from "../src/device/relay-call.ts";
import { testEnv, WAIT_MS } from "./support/client.ts";
import { DEVICE, FAKE as FAKE_OMO } from "./support/omo-rig.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// Without thread tools a read by name runs `omo thread read`. A relay CLI that never answers
// must not hold the read, and the selection lease it runs under, past the read's deadline. The
// test is the deadline's clock: it ends the read once the stand-in holds it.

let rig: Rig;
let release: string;

beforeEach(() => {
  rig = makeRig();
  release = join(rig.base, "read-release");
  rig.set("FAKE_RELAY_HOLD_READ", release);
});

afterEach(() => {
  writeFileSync(release, "");
  rig.dispose();
});

test("a relay CLI read still unanswered at its deadline is device_unavailable", async () => {
  const client = connect({ env: testEnv(rig), home: rig.base, bins: { omo: FAKE_OMO } });
  const deadline = new AbortController();
  const route = { kind: "omo-threads", device: DEVICE, thread: "planner", byId: false } as const;

  const read = relayCall(
    client.settings,
    route,
    "thread_read",
    { thread: "planner" },
    deadline.signal,
  )
    .then(() => "answered")
    .catch((error: unknown) => (error instanceof Refusal ? error.body.code : error));
  expect(await waitForFile(heldFile(release), WAIT_MS)).toBe(true);
  deadline.abort();

  expect(await read).toBe("device_unavailable");
});
