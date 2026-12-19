import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { connect } from "../sdk.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { reserveSlot } from "../src/core/thread-store/slots.ts";
import * as slots from "../src/core/thread-store/slots.ts";
import * as steers from "../src/core/thread-store/steers.ts";
import { ringBell } from "../src/core/thread-store/inbox-bell.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { publishSteer, readSteer, type SteerSlot } from "../src/core/thread-store/steers.ts";
import { watchPaths } from "../src/core/disk/tail.ts";
import { turnFiles } from "../src/core/thread-store/slots.ts";
import { quiet, testEnv, WAIT_MS } from "./support/client.ts";
import { noticedWatching } from "./support/notices.ts";
import { makeRig } from "./support/rig.ts";

// A runner's inbox watches turns/ and rescans only every few seconds, so a steer written into a
// slot folder that already existed reaches it only if the publish changes turns/ itself. Two
// checks: the publish changes turns/ (its mtime, which every platform moves for an entry made or
// removed there and none for a write inside a slot); and a consumer that has looked, found the
// slot empty and is waiting on turns/ is woken by the publish and reads the completed steer. That
// consumer's watch is one the test notices itself, once the publish has changed turns/: a platform
// watch gives no notice of when it is armed (macOS arms its streams on another thread and rebuilds
// every stream of the process whenever a watch is added or closed), so a publish can land before
// it hears anything, and a real inbox is woken by its bell as well (steer-bell.test.ts). The
// last test does the same through the public SDK with a real runner whose inbox never rescans:
// only the publish's own change can bring the steer to the running turn. Its signal is the steer's
// settled receipt, awaited while the turn is still held: the send's own answer may read
// `pending` on a loaded machine (it waits a fixed time), whereas only a publish no inbox sees
// leaves the steer unsettled for as long as the turn runs.

// The longest timer Bun keeps (a larger one is cut to 1 ms): far past any test's watchdog.
const NO_RESCAN_MS = 2_147_483_647;
const LONG_AGO = new Date("2001-01-01T00:00:00Z");

let dir: string | undefined;

afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

const threadWithSlot = async (): Promise<{ readonly thread: string; readonly slot: TurnId }> => {
  const thread = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-publish-")));
  dir = thread;
  return { thread, slot: await reserveSlot(thread) };
};

test("publishing a steer into a slot that already existed changes turns/ itself", async () => {
  const { thread, slot } = await threadWithSlot();
  const turns = join(thread, "turns");
  utimesSync(turns, LONG_AGO, LONG_AGO);

  await publishSteer(thread, slot, { target: TurnId("t0001"), message: "turn left" });

  expect(statSync(turns).mtimeMs).toBeGreaterThan(LONG_AGO.getTime());
  expect(readdirSync(turns).filter((name) => name.startsWith("."))).toEqual([]);
});

test("a consumer waiting on turns/ for an empty slot is woken by the publish and reads the steer", async () => {
  const { thread, slot } = await threadWithSlot();
  const turns = join(thread, "turns");
  const { watching, notice } = noticedWatching();
  const waiting = Promise.withResolvers<void>();
  const wakes: number[] = [];
  let published = Number.POSITIVE_INFINITY;
  const consume = async (): Promise<SteerSlot> => {
    const changes = watchPaths([turns], NO_RESCAN_MS, watching);
    try {
      for (;;) {
        const steer = await readSteer(thread, slot);
        if (steer !== undefined) return steer;
        waiting.resolve();
        await changes.next();
        wakes.push(performance.now());
      }
    } finally {
      changes.close();
    }
  };
  const consumed = consume();
  await waiting.promise;
  utimesSync(turns, LONG_AGO, LONG_AGO);

  published = performance.now();
  await publishSteer(thread, slot, { target: TurnId("t0001"), message: "turn left" });
  // The change a watch on turns/ reports, made by the publish alone: its notice follows it.
  const changed = statSync(turns).mtimeMs > LONG_AGO.getTime();
  notice();
  const steer = await consumed;

  expect(changed).toBe(true);
  expect(steer.request).toMatchObject({ target: "t0001", message: "turn left" });
  expect(wakes.length).toBeGreaterThan(0);
  expect(wakes.every((at) => at >= published)).toBe(true);
});

test("a runner whose inbox never rescans takes a steer sent through the SDK into its running turn", async () => {
  const rig = makeRig();
  const originalReserve = slots.reserveSlot;
  const originalRead = steers.readSteer;
  const seen = Promise.withResolvers<void>();
  let running: Promise<void> | undefined;
  const reserve = spyOn(slots, "reserveSlot");
  const read = spyOn(steers, "readSteer");
  try {
    rig.hold();
    rig.set("FAP_DRIVERS_RESCAN_MS", String(NO_RESCAN_MS));
    const client = connect({ env: testEnv(rig), home: rig.base });
    const home = await rig.thread({ mode: "rpc" });
    const thread = basename(home);
    await rig.queue(home, "first");
    running = runThread(home);
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
    read.mockImplementation(async (path, slot) => {
      const row = await originalRead(path, slot);
      if (path === home && slot === "t0002" && row === undefined) seen.resolve();
      return row;
    });
    // The sender cannot publish until the real inbox has scanned this exact reservation.
    const reserved = Promise.withResolvers<TurnId>();
    reserve.mockImplementation(async (path) => {
      const slot = await originalReserve(path);
      reserved.resolve(slot);
      // A watch may not report the reservation (macOS under load): the bell makes the inbox look.
      await ringBell(path);
      await seen.promise;
      return slot;
    });
    const steered = await client.thread_send({ thread, message: "turn left", delivery: "steer" });
    const slot = await reserved.promise;
    const settled = await waitForFile(turnFiles(home, slot).receipt, WAIT_MS);
    const outcome = (await originalRead(home, slot))?.outcome;
    rig.release();
    await quiet(client, thread);

    expect(steered).toMatchObject({ kind: "ok", delivery: "steer" });
    expect({ settled, outcome }).toEqual({
      settled: true,
      outcome: { delivery: "steer", turn_id: TurnId("t0001") },
    });
  } finally {
    reserve.mockRestore();
    read.mockRestore();
    rig.release();
    await running;
    rig.dispose();
  }
}, 60_000);
