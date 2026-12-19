import { expect, test } from "bun:test";
import { Refusal } from "../src/core/primitives/result.ts";
import { outcomeOf, type Op } from "../src/device/omo-outcome.ts";
import { requireCapability, type Need } from "../src/driver-kit/capabilities.ts";
import { ok, quietAll } from "./support/client.ts";
import { pipeOpens, makeReach } from "./support/reach.ts";
import { makeRig } from "./support/rig.ts";

// A harness refuses a call it lacks the capability for before anything is queued
// (driver-kit/capabilities.ts requireCapability). A device's refusal of that kind keeps its own code:
// nothing ran there, so it is not delivery_unknown.

const capabilities = {
  steer: false,
  resume: true,
  fork: false,
  structured_output: "prompted",
  usage: "tokens",
  presets: ["read-only"],
  reasoning: ["low"],
  handover: "index",
  models: "free",
  placement: "local",
} as const;

const refusalFor = (need: Need): Refusal => {
  try {
    requireCapability({ id: "lacking", capabilities }, need);
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    // As the receiver's answer reaches this machine.
    return new Refusal(error.body.code, error.body.message, {
      ...error.body,
      details: { ...error.body.details, answered_by: "device" },
    });
  }
  throw new Error(`${need.kind} was not refused`);
};

const ROWS: readonly (readonly [Op, Need])[] = [
  ["send", { kind: "feature", feature: "steer" }],
  ["create", { kind: "preset", preset: "auto" }],
  ["create", { kind: "reasoning", level: "high" }],
  ["set_reasoning", { kind: "reasoning", level: "high" }],
];

for (const [op, need] of ROWS)
  test(`a device's ${op} refused for an unsupported ${need.kind} was not delivered`, () => {
    expect(outcomeOf(op, refusalFor(need))).toBe("not_delivered");
  });

for (const route of ["exec", "pipe"] as const)
  test(`a steer to a device thread without steer is unsupported on the ${route} route`, async () => {
    const rig = makeRig();
    const reach = makeReach(rig, "ssh");
    try {
      const client = reach.client({ FAP_DRIVERS_LINK: route });
      const { thread } = ok(
        await client.device("far-box").thread_create({ harness: "echo", name: "printer" }),
      ).thread;

      const sent = await client.thread_send({ thread, message: "turn left", delivery: "steer" });

      expect(pipeOpens(reach) > 0).toBe(route === "pipe");
      expect(sent).toMatchObject({
        kind: "error",
        error: {
          code: "unsupported",
          next_action: expect.stringContaining("follow_up"),
          details: { kind: "feature", wanted: "steer", reason: "steer_unsupported" },
        },
      });
      expect(sent.kind === "error" ? sent.error.details?.["prior_effect"] : true).toBeUndefined();
    } finally {
      await quietAll(reach.there);
      rig.dispose();
    }
  });
