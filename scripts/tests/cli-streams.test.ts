import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Harness, ThreadEvent } from "../sdk.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { clientFor, ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { BUN, CLI, run } from "./support/cli-run.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { readUntil } from "./support/stream.ts";

// The command line's event streams: a receipt's watch command, watch --all and events.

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

test("a watch started after the turn ended still prints its turn_ended line and exits", async () => {
  const created = ok(await client.thread_create({ harness: "echo", prompt: "quick" }));
  const receipt = created.prompt;
  expect(await waitForFile(receipt?.result_path ?? "", WAIT_MS)).toBe(true);
  await quiet(client, created.thread.thread);

  const { lines, exit_code } = await run(rig, ["sh", "-c", receipt?.watch_command ?? ""]);

  expect(exit_code).toBe(0);
  expect(lines.some((line) => line.startsWith("turn_ended t0001 success echo: quick"))).toBe(true);
  expect(lines.at(-1)).toBe("idle");
});

test("watch --all prints lines from two threads", async () => {
  rig.hold();
  client = clientFor(rig);
  ok(await client.thread_create({ harness: "echo", name: "left", prompt: "a" }));
  ok(await client.thread_create({ harness: "echo", name: "right", prompt: "b" }));
  const watcher = Bun.spawn([BUN, CLI, "watch", "--all"], {
    env: testEnv(rig),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const both = (kind: string) => (text: string) =>
    text.includes(`left ${kind} `) && text.includes(`right ${kind} `);

  const started = await readUntil(watcher.stdout, both("turn_started"));
  rig.release();
  const ended = await readUntil(watcher.stdout, both("turn_ended"));
  watcher.kill();
  await watcher.exited;

  expect(both("turn_started")(started)).toBe(true);
  expect(both("turn_ended")(ended)).toBe(true);
});

test("events --replay --until-idle prints the SDK's events whole, seq included", async () => {
  const prompt = "x".repeat(400);
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt })).thread;
  await quiet(client, thread);
  const expected: ThreadEvent[] = [];
  for await (const event of client.events({ thread, replay: true, until_idle: true })) {
    expected.push(event);
  }

  const { lines } = await run(rig, [BUN, CLI, "events", thread, "--replay", "--until-idle"]);

  const printed: unknown[] = lines.map((line) => JSON.parse(line));
  expect(printed).toEqual(expected);
  expect(printed).toContainEqual(
    expect.objectContaining({ kind: "assistant", text: `echo: ${prompt}` }),
  );
});
