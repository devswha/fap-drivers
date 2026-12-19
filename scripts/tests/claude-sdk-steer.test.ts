import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { heldFile, KIT_ENV } from "../src/conformance/protocol.ts";
import type { TurnOutcome } from "../src/driver-kit/contract.ts";
import { LATE_STEER } from "../src/drivers/claude-sdk/steers.ts";
import { sdkSurface } from "../src/drivers/claude-sdk/surface.ts";
import { makeRig, type Rig } from "./support/fake-claude-sdk/rig.ts";

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  await rig.dispose();
});

// The steer is offered once the fake holds the turn, and the turn is released once Claude Code
// has read the steer, so its fate is decided at the turn's result.
const steeredTurn = async (extra: Readonly<Record<string, string>>) => {
  const conversation = sdkSurface().open(rig.thread("full-access", extra));
  const turn = rig.io();
  const running: Promise<TurnOutcome> = conversation.run(
    { turn_id: "t0001", message: "first prompt", model: "opus" },
    turn.io,
  );
  try {
    await rig.when(() => existsSync(heldFile(rig.release)));
    turn.offer("s1", "steer text");
    await rig.when(() => rig.stdin().some((line) => line.includes("steer text")));
  } finally {
    writeFileSync(rig.release, "");
  }
  const outcome = await running;
  turn.close();
  await conversation.close();
  const runs = rig.stdin().filter((line) => line.includes("steer text")).length;
  return { outcome, turn, runs };
};

const lateNotice = { type: "notice", text: LATE_STEER } as const;

test("a steer the running turn takes in is acked and runs once", async () => {
  const { outcome, turn, runs } = await steeredTurn({ [KIT_ENV.mode]: "hold" });

  expect(outcome.status).toBe("success");
  expect(turn.answers).toEqual(["ack s1"]);
  expect(runs).toBe(1);
});

test("a steer still queued and dropped on cancel is handed back to the core", async () => {
  const { outcome, turn } = await steeredTurn({ [KIT_ENV.mode]: "hold,ignore_steer" });

  expect(outcome.status).toBe("success");
  expect(turn.answers).toEqual(["refuse s1"]);
  expect(turn.events).not.toContainEqual(lateNotice);
});

test("a steer whose cancel came too late is read into the same turn and acked", async () => {
  const { outcome, turn, runs } = await steeredTurn({
    [KIT_ENV.mode]: "hold,ignore_steer",
    FAKE_CLAUDE_SDK_CANCEL: "late",
  });

  expect(outcome.status).toBe("success");
  expect(turn.answers).toEqual(["ack s1"]);
  expect(turn.events).toContainEqual(lateNotice);
  expect(runs).toBe(1);
});

test("a cancel that fails is no confirmation: the steer runs in the same turn", async () => {
  const { outcome, turn, runs } = await steeredTurn({
    [KIT_ENV.mode]: "hold,ignore_steer",
    FAKE_CLAUDE_SDK_CANCEL: "reject",
  });

  expect(outcome.status).toBe("success");
  expect(turn.answers).toEqual(["ack s1"]);
  expect(turn.events).toContainEqual(lateNotice);
  expect(runs).toBe(1);
});

test("a stream that ends before the late steer's result does not report the first answer", async () => {
  const { outcome, turn } = await steeredTurn({
    [KIT_ENV.mode]: "hold,ignore_steer",
    FAKE_CLAUDE_SDK_CANCEL: "late",
    FAKE_CLAUDE_SDK_EOF: "late",
  });

  expect(outcome.status).toBe("error");
  expect(outcome.error).toContain("steer");
  expect(turn.answers).toEqual(["ack s1"]);
});
