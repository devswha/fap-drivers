import { afterEach, beforeEach, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { signalGroup } from "../src/core/process/group-ending.ts";
import type { Transport } from "../src/device/reach.ts";
import { clientFor, ok, quietAll, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { readUntil } from "./support/stream.ts";

let rig: Rig;
let reach: Reach | undefined;
// Each watch a test started. One still running when its test ends (an assertion failed before it
// exited) is stopped with everything it started, the way a person stops a watch.
const watches: Subprocess[] = [];

beforeEach(() => {
  rig = makeRig();
  reach = undefined;
});

afterEach(async () => {
  for (const child of watches.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) signalGroup(child.pid, "SIGTERM");
    await child.exited;
  }
  rig.release();
  if (reach !== undefined) await quietAll(reach.there);
  // A device thread's pointer is followed through the reach, so the client that has one asks.
  await quietAll(reach?.client() ?? clientFor(rig));
  rig.dispose();
});

const over = (transport: Transport): Reach => {
  reach = makeReach(rig, transport);
  return reach;
};

// zsh by default, and bash with failglob, refuse a pattern that matches no file instead of
// passing it on as the word it is.
const STRICT_SHELL = ["bash", "-O", "failglob", "-c"] as const;

// A watch command is a line for the caller's own shell, so the tests run it as one process, the
// leader of its own group.
const watchChild = (
  env: Record<string, string>,
  line: string,
  shell: readonly string[] = ["sh", "-c"],
) => {
  const child = Bun.spawn([...shell, line], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  watches.push(child);
  return child;
};

const runWatch = async (env: Record<string, string>, line: string, shell?: readonly string[]) => {
  const child = watchChild(env, line, shell);
  const [stdout, stderr, exit_code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stderr, exit_code, lines: stdout.trim().split("\n") };
};

const ended = (lines: readonly string[]): boolean =>
  lines.some((line) => line === "turn_ended t0001 success echo: watch me");

for (const transport of ["ssh", "hc"] as const satisfies readonly Transport[]) {
  test(`over ${transport}, the watch command of a device receipt prints the turn as it runs and exits at idle`, async () => {
    const opened = over(transport);
    // The runner holds the turn on the device, so the watch is running while the turn still is.
    const holder = opened.client({ [KIT_ENV.mode]: "hold", [KIT_ENV.hold]: rig.releaseFile });
    const created = ok(
      await holder.device("far-box").thread_create({ harness: "echo", prompt: "watch me" }),
    );

    const child = watchChild(opened.env, created.prompt?.watch_command ?? "");
    const started = await readUntil(child.stdout, (text) => text.includes("turn_started t0001"));
    rig.release();
    const shown = await readUntil(child.stdout, (text) => text.includes("idle"));
    const [, exit_code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
    const lines = (started + shown).trim().split("\n");

    expect(lines.some((line) => line === "turn_started t0001 m1")).toBe(true);
    expect(ended(lines)).toBe(true);
    expect(lines.at(-1)).toBe("idle");
    expect(exit_code).toBe(0);
  }, 60_000);

  test(`over ${transport}, the watch command still prints a turn that ended before it started`, async () => {
    const opened = over(transport);
    const there = opened.client().device("far-box");
    const created = ok(await there.thread_create({ harness: "echo", prompt: "watch me" }));
    const receipt = created.prompt;
    const read = ok(await there.thread_read({ thread: created.thread.thread, wait_ms: WAIT_MS }));

    const { lines, exit_code } = await runWatch(opened.env, receipt?.watch_command ?? "");

    expect(read.turn).toMatchObject({ status: "success", response: "echo: watch me" });
    expect(ended(lines)).toBe(true);
    expect(lines.at(-1)).toBe("idle");
    expect(exit_code).toBe(0);
  }, 60_000);
}

test("over hc, a roster name the shell reads as a pattern reaches the watch as one word", async () => {
  // The reach names the machine as its roster does: `<host>[CLI]`.
  rig.set(
    "FAKE_HC_MACHINES",
    JSON.stringify({ machines: [{ name: "far-box[CLI]", host: "far-box", state: "connected" }] }),
  );
  const opened = over("hc");
  const there = opened.client().device("far-box[CLI]");
  const created = ok(await there.thread_create({ harness: "echo", prompt: "watch me" }));
  ok(await there.thread_read({ thread: created.thread.thread, wait_ms: WAIT_MS }));
  const command = created.prompt?.watch_command ?? "";

  const { lines, exit_code } = await runWatch(opened.env, command, STRICT_SHELL);

  expect(ended(lines)).toBe(true);
  expect(lines.at(-1)).toBe("idle");
  expect(exit_code).toBe(0);
}, 60_000);

test("the watch command for a thread that is not on the device says so and exits 1", async () => {
  const opened = over("ssh");
  const there = opened.client().device("far-box");
  const created = ok(await there.thread_create({ harness: "echo", prompt: "absent" }));
  // The receipt's own command, its thread swapped for one no machine has.
  const command = (created.prompt?.watch_command ?? "").replace(
    `far-box/${created.thread.thread}`,
    "far-box/01a20000-0000-7000-8000-000000000001",
  );

  const { stderr, exit_code } = await runWatch(opened.env, command);

  expect(exit_code).toBe(1);
  expect(stderr.trim()).toStartWith("not_found:");
}, 60_000);
