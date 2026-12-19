import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Harness } from "../sdk.ts";
import { clientFor, ok, quietAll, testEnv } from "./support/client.ts";
import { BUN, CLI, run } from "./support/cli-run.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// `cli.ts call <op>`: one SDK call, its parameters the JSON argument or stdin with `-`, its answer
// printed as JSON. A bare call never reads stdin, so a caller whose stdin stays open is answered
// (code-yeongyu/fap-drivers#4); the route's `--device local` form, which every skill version sends, still reads it.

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

test("call thread_create with JSON on stdin after - prints an ok result", async () => {
  const { stdout } = await run(
    rig,
    [BUN, CLI, "call", "thread_create", "-"],
    '{"harness":"echo","prompt":"hi"}',
  );

  expect(JSON.parse(stdout)).toMatchObject({ kind: "ok", prompt: { turn_id: "t0001" } });
});

test("call thread_create with an unknown harness lists the harness ids", async () => {
  const { stdout } = await run(rig, [BUN, CLI, "call", "thread_create", '{"harness":"nope"}']);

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

  const { stdout } = await run(rig, [BUN, CLI, "call", "thread_create", "-"], input);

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

test("a bare call answers and exits while its stdin stays open", async () => {
  const child = Bun.spawn([BUN, CLI, "call", "thread_list"], {
    env: testEnv(rig),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  // Only a hang reaches the bound: a call that reads nothing exits in well under a second.
  const hang = AbortSignal.timeout(20_000);
  const exited = await Promise.race([
    child.exited,
    new Promise<"hung">((resolve) => hang.addEventListener("abort", () => resolve("hung"))),
  ]);
  if (exited === "hung") child.kill();

  expect(exited).toBe(0);
  expect(JSON.parse(await new Response(child.stdout).text())).toMatchObject({
    kind: "ok",
    threads: [],
  });
});

test("the route's call --device local still reads its parameters from stdin", async () => {
  const { stdout } = await run(
    rig,
    [BUN, CLI, "call", "thread_list", "--device", "local"],
    '{"bogus":1}',
  );

  expect(JSON.parse(stdout)).toMatchObject({
    kind: "error",
    error: { code: "invalid_arguments", details: { unknown: ["bogus"] } },
  });
});

test("call with --device and no name is refused, not run on this machine", async () => {
  const input = '{"harness":"echo"}';

  const { stdout } = await run(rig, [BUN, CLI, "call", "thread_create", "--device"], input);

  expect(JSON.parse(stdout)).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } });
  expect(ok(await client.thread_list()).threads).toEqual([]);
});
