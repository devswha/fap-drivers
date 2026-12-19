import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { gone } from "../src/conformance/waits.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { readResult, turnFiles } from "../src/core/thread-store/turns.ts";
import { WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const T1 = TurnId("t0001");

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

test("an interrupt before the child exists ends the turn interrupted without a launch", async () => {
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "a");
  writeFileSync(turnFiles(dir, T1).interrupt, "{}");

  await runThread(dir);

  expect((await readResult(dir, T1))?.status).toBe("interrupted");
  expect(rig.fake().filter((line) => line.kind === "launch")).toHaveLength(0);
});

test("an interrupt the harness ignores ends its whole process group after the escalation delay", async () => {
  const dir = await rig.thread({ mode: "print" });
  rig.set("FAKE_ECHO_STUBBORN", "1");
  rig.hold();
  await rig.queue(dir, "a");
  const running = runThread(dir, { kill_after_ms: 50 });
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  writeFileSync(turnFiles(dir, T1).interrupt, "{}");
  await running;

  const group = rig
    .fake()
    .filter((line) => line.kind === "launch" || line.kind === "spawned")
    .map((line) => line.pid);
  expect((await readResult(dir, T1))?.status).toBe("interrupted");
  expect(group).toHaveLength(2);
  expect(await Promise.all(group.map(gone))).toEqual([true, true]);
});

test.each(["print", "rpc"] as const)(
  "an interrupt the %s harness obeys at once still ends the helper left in its group",
  async (mode) => {
    const dir = await rig.thread({ mode });
    rig.set("FAKE_ECHO_HELPER", "1");
    rig.hold();
    await rig.queue(dir, "a");
    const running = runThread(dir);
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

    writeFileSync(turnFiles(dir, T1).interrupt, "{}");
    expect(await waitForFile(turnFiles(dir, T1).result, WAIT_MS)).toBe(true);

    const helpers = rig
      .fake()
      .filter((line) => line.kind === "spawned")
      .map((line) => line.pid);
    expect((await readResult(dir, T1))?.status).toBe("interrupted");
    expect(helpers).toHaveLength(1);
    expect(await Promise.all(helpers.map(gone))).toEqual([true]);
    await running;
  },
);
