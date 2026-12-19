import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { basename } from "node:path";

// A steer is published by one rename, but a watch on turns/ may never report it: on macOS a change
// that closely follows another one goes unreported under load. So the runner's inbox must hear
// the publish through something no watch can drop. Here the watch on turns/ hears nothing at all
// and the inbox never rescans; a steer sent into the running turn must still be taken and settled.
// The mock is installed before anything that loads the watch helper is imported.

const tail = await import("../src/core/disk/tail.ts");
const realWatch = tail.watchPaths;
// Deaf only while the test that needs it runs: the mock outlives this file.
let deaf = false;
// What the mock last handed the real watch, so a test can see the mock pass turns/ through again.
let forwarded: readonly string[] = [];
await mock.module("../src/core/disk/tail.ts", () => ({
  ...tail,
  watchPaths: (...[paths, ...rest]: Parameters<typeof realWatch>) => {
    forwarded = deaf ? paths.filter((path) => !path.endsWith("/turns")) : paths;
    return realWatch(forwarded, ...rest);
  },
}));
const { connect } = await import("../sdk.ts");
const { waitForFile } = await import("../src/core/disk/files.ts");
const { TurnId } = await import("../src/core/primitives/ids.ts");
const { runThread } = await import("../src/core/turn-runner/runner.ts");
const { readSteer } = await import("../src/core/thread-store/steers.ts");
const { turnFiles } = await import("../src/core/thread-store/turns.ts");
const { quiet, testEnv, WAIT_MS } = await import("./support/client.ts");
const { makeRig } = await import("./support/rig.ts");
const { join } = await import("node:path");

// Longer than the test runs: only something other than a rescan can wake the inbox.
const NO_RESCAN_MS = 2_147_483_647;

let rig: ReturnType<typeof makeRig>;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

test("a steer published while the turns/ watch hears nothing is taken into the running turn", async () => {
  deaf = true;
  try {
    await steerIntoHeldTurn();
  } finally {
    deaf = false;
  }
}, 60_000);

const steerIntoHeldTurn = async (): Promise<void> => {
  rig.hold();
  rig.set("FAP_DRIVERS_RESCAN_MS", String(NO_RESCAN_MS));
  const client = connect({ env: testEnv(rig), home: rig.base });
  const home = await rig.thread({ mode: "rpc" });
  const thread = basename(home);
  await rig.queue(home, "first");
  const running = runThread(home);
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const steered = await client.thread_send({ thread, message: "turn left", delivery: "steer" });
  const slot = TurnId("t0002");
  const settled = await waitForFile(turnFiles(home, slot).receipt, WAIT_MS);
  const outcome = (await readSteer(home, slot))?.outcome;
  rig.release();
  await quiet(client, thread);
  await running;

  expect(steered).toMatchObject({ kind: "ok", delivery: "steer" });
  expect({ settled, outcome }).toEqual({
    settled: true,
    outcome: { delivery: "steer", turn_id: TurnId("t0001") },
  });
};

// The mock stays installed for every later file of the same process: once the deaf test is over,
// a watch on turns/ hears a change again.
test("after the deaf test, a watch on turns/ is handed to the real watch again", async () => {
  const turns = join(rig.base, "turns");
  const { watchPaths } = await import("../src/core/disk/tail.ts");
  const watched = watchPaths([turns], NO_RESCAN_MS);
  watched.close();

  expect(forwarded).toEqual([turns]);
});
