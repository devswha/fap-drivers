import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Harness } from "../sdk.ts";
import { clientFor, ok, quietAll } from "./support/client.ts";
import { BUN, CLI, run } from "./support/cli-run.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// `cli.ts call <op>`: one SDK call with JSON parameters on stdin, its answer printed as JSON.

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

test("call thread_create with JSON on stdin prints an ok result", async () => {
  const { stdout } = await run(
    rig,
    [BUN, CLI, "call", "thread_create"],
    '{"harness":"echo","prompt":"hi"}',
  );

  expect(JSON.parse(stdout)).toMatchObject({ kind: "ok", prompt: { turn_id: "t0001" } });
});

test("call thread_create with an unknown harness lists the harness ids", async () => {
  const { stdout } = await run(rig, [BUN, CLI, "call", "thread_create"], '{"harness":"nope"}');

  expect(JSON.parse(stdout)).toMatchObject({
    kind: "error",
    error: {
      code: "invalid_arguments",
      details: { harnesses: expect.arrayContaining(["agy", "echo"]) },
    },
  });
});

test("call thread_create with a device parameter is refused naming the key", async () => {
  const input = '{"harness":"echo","device":"far-box"}';

  const { stdout } = await run(rig, [BUN, CLI, "call", "thread_create"], input);

  expect(JSON.parse(stdout)).toMatchObject({
    kind: "error",
    error: {
      code: "invalid_arguments",
      next_action: "Call device(name).thread_create.",
      details: { unknown: ["device"] },
    },
  });
  expect(ok(await client.thread_list()).threads).toEqual([]);
});

test("call with --device and no name is refused, not run on this machine", async () => {
  const input = '{"harness":"echo"}';

  const { stdout } = await run(rig, [BUN, CLI, "call", "thread_create", "--device"], input);

  expect(JSON.parse(stdout)).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } });
  expect(ok(await client.thread_list()).threads).toEqual([]);
});
