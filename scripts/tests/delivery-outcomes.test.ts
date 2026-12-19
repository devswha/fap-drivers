import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect } from "../sdk.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { outcomeOf, type Op } from "../src/device/omo-outcome.ts";
import type { ToolCall } from "../src/device/tools-port.ts";
import { ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { omoClient, sessionText, standInOmo } from "./support/omo-stand-in.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

// Every answer omo gives a call that changes a thread is delivered, not delivered or unknown, and
// only a call not delivered is ever sent again or queued.

const PROD = "00000000000040008000000000000002";

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  rig.release();
  rig.dispose();
});

// Each row is what omo 5.1.83 shows for that op: a code it raises before changing anything, or one
// it may raise after a first step took effect, or one this table does not know.
const ROWS: readonly (readonly [Op, string, "not_delivered" | "unknown"])[] = [
  ["send", "not_found", "not_delivered"],
  ["send", "invalid_arguments", "not_delivered"],
  ["send", "not_steerable", "not_delivered"],
  ["send", "pair_loop_guard", "not_delivered"],
  ["send", "delivered_unconfirmed", "unknown"],
  ["send", "idempotency_uncertain", "unknown"],
  ["send", "prompt_not_started", "unknown"],
  ["send", "queue_full", "not_delivered"],
  ["send", "unsupported", "unknown"],
  ["create", "alias_taken", "unknown"],
  ["create", "host_unavailable", "unknown"],
  ["rename", "alias_taken", "unknown"],
  ["rename", "not_resumable", "unknown"],
  ["rename", "scope_denied", "unknown"],
  ["close", "unsupported", "unknown"],
  ["close", "not_found", "not_delivered"],
  ["set_model", "model_not_found", "not_delivered"],
  ["set_model", "thinking_level_unsupported", "unknown"],
  ["create", "invalid_arguments", "unknown"],
  ["interrupt", "model_not_found", "unknown"],
  ["send", "a_code_omo_adds_later", "unknown"],
];

for (const [op, code, outcome] of ROWS) {
  test(`omo's ${code} answering ${op} means ${outcome}`, () => {
    const refusal = new Refusal("unsupported", code, { details: { tool_code: code } });

    expect(outcomeOf(op, refusal)).toBe(outcome);
  });
}

test("this harness's own refusals before omo is asked are not delivered; a lost answer is unknown", () => {
  const env = new Refusal("unsupported", "env", { details: { reason: "env_relay" } });
  const lost = new Refusal("device_unavailable", "no answer");

  expect([outcomeOf("send", env), outcomeOf("send", lost)]).toEqual(["not_delivered", "unknown"]);
});

const errorJson = (code: string): string =>
  JSON.stringify({
    kind: "error",
    error: { code, message: code, details: { reason: "engine_restarted" } },
  });

for (const [code, ran, times, delivery] of [
  ["delivered_unconfirmed", true, 1, "uncertain"],
  ["idempotency_uncertain", true, 1, "uncertain"],
  ["idempotency_uncertain", false, 0, "uncertain"],
  ["not_steerable", false, 1, "follow_up"],
] as const) {
  test(`a steer omo answers ${code} (${ran ? "taken" : "not taken"}) reaches the session ${times} time(s), receipt ${delivery}`, async () => {
    rig.hold();
    const client = omoClient(
      rig,
      standInOmo(rig, "--steer", ran, { stdout: errorJson(code), code: 1 }),
    );
    const made = ok(await client.device(PROD).thread_create({ harness: "omo", prompt: "hold" }));
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

    const sent = ok(
      await client.thread_send({
        thread: made.thread.thread,
        message: "one steer",
        delivery: "steer",
      }),
    );
    rig.release();
    ok(await client.thread_read({ thread: made.thread.thread, wait_ms: WAIT_MS }));
    await quietAll(client);

    expect(sent).toMatchObject({ delivery });
    expect(sessionText().split("one steer").length - 1).toBe(times);
    // A declined steer runs as a second relay turn: two turns of omo processes.
  }, 15_000);
}

test("an interrupt omo answers interrupted: false does not answer interrupted", async () => {
  rig.hold();
  const declined = JSON.stringify({ kind: "ok", interrupted: false });
  const client = omoClient(
    rig,
    standInOmo(rig, "remote interrupt", false, { stdout: declined, code: 0 }),
  );
  const made = ok(await client.device(PROD).thread_create({ harness: "omo", prompt: "hold" }));
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const stopped = ok(await client.thread_interrupt({ thread: made.thread.thread }));
  rig.release();
  await quietAll(client);

  expect(stopped).toMatchObject({ interrupted: false });
});

test("a tools send whose answer never comes back says delivery is unknown", async () => {
  const tools = {
    ...toolsWith([]),
    thread_send: (async () => {
      throw new Error("ECONNRESET");
    }) satisfies ToolCall,
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  ok(await client.device("far-box").thread_create({ harness: "omo", name: "target" }));

  const sent = await client.thread_send({ thread: "target", message: "hi" });

  expect(sent).toMatchObject({ kind: "error", error: { details: { reason: "delivery_unknown" } } });
});
