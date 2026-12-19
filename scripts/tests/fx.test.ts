import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { runConformance } from "../conformance.ts";
import { connect, type Harness } from "../sdk.ts";
import { driver } from "../src/drivers/fx.ts";
import { FAIL_TEXT, KIT_ENV } from "../src/conformance/protocol.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const binary = join(import.meta.dir, "support", "fake-fx.ts");
let rig: Rig;
let client: Harness;
beforeEach(() => {
  rig = makeRig();
  client = connect({ env: testEnv(rig), home: rig.base, bins: { fx: binary } });
});
afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});
test("fx passes the driver contract", async () => {
  const results = await runConformance(driver, { binary, state_dir: join(rig.base, "kit") });
  expect(results.filter((r) => r.verdict === "fail")).toEqual([]);
}, 240_000);
test("fx sends prompts on stdin, keeps provider and effort on resume and returns only final_output", async () => {
  const { thread } = ok(
    await client.thread_create({
      harness: "fx",
      parent: "none",
      prompt: "tool",
      permission_preset: "auto",
      model: "org/model",
      reasoning: "medium",
      extra_args: ["--provider", "custom"],
    }),
  ).thread;
  await quiet(client, thread);
  const first = ok(await client.thread_read({ thread })).turn;
  expect(first?.response).toBe("READY");
  expect(first?.failures?.since_last_edit).toBe(1);
  ok(await client.thread_send({ thread, message: "next" }));
  await quiet(client, thread);
  const args = ["ask", "--stream-events", "--auto", "--model", "org/model", "--effort", "medium"];
  const provider = ["--provider", "custom"];
  expect(
    rig
      .fake()
      .filter((f) => f.kind === "launch")
      .map((f) => f.argv),
  ).toEqual([
    [...args, ...provider],
    [...args, "--resume", "session-test", ...provider],
  ]);
  expect(
    rig
      .fake()
      .filter((f) => f.kind === "stdin")
      .map((f) => f.text),
  ).toEqual(["tool", "next"]);
}, 60_000);

test("fx leaves the saved model in effect and never promotes partial output on failure", async () => {
  rig.set(KIT_ENV.mode, "fail");
  client = connect({ env: testEnv(rig), home: rig.base, bins: { fx: binary } });
  const { thread } = ok(
    await client.thread_create({ harness: "fx", prompt: "hello", parent: "none" }),
  ).thread;
  await quiet(client, thread);
  expect(rig.fake().find((f) => f.kind === "launch")?.argv).toEqual([
    "ask",
    "--stream-events",
    "--full-access",
  ]);
  expect(ok(await client.thread_read({ thread })).turn).toMatchObject({
    status: "error",
    error: FAIL_TEXT,
    response: "",
  });
}, 60_000);
