import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { Harness, ThreadEvent } from "../sdk.ts";
import type { FleetNode, FleetSnapshot } from "../src/core/fleet.ts";
import { renderFleet } from "../src/faces/cli/fleet-render.ts";
import { savePointer } from "../src/device/pointers.ts";
import { waitForFile } from "../src/core/files.ts";
import { clientFor, ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { readUntil } from "./support/stream.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");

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

const bun = (): string => Bun.which("bun") ?? "bun";

const run = async (argv: readonly string[], input = "") => {
  const child = Bun.spawn([...argv], {
    env: testEnv(rig),
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, exit_code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { stdout, exit_code, lines: stdout.trim().split("\n") };
};

test("call thread_create with JSON on stdin prints an ok result", async () => {
  const { stdout } = await run(
    [bun(), CLI, "call", "thread_create"],
    '{"harness":"echo","prompt":"hi"}',
  );

  expect(JSON.parse(stdout)).toMatchObject({ kind: "ok", prompt: { turn_id: "t0001" } });
});

test("call thread_create with an unknown harness lists the harness ids", async () => {
  const { stdout } = await run([bun(), CLI, "call", "thread_create"], '{"harness":"nope"}');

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

  const { stdout } = await run([bun(), CLI, "call", "thread_create"], input);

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

  const { stdout } = await run([bun(), CLI, "call", "thread_create", "--device"], input);

  expect(JSON.parse(stdout)).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } });
  expect(ok(await client.thread_list()).threads).toEqual([]);
});

test("a watch started after the turn ended still prints its turn_ended line and exits", async () => {
  const created = ok(await client.thread_create({ harness: "echo", prompt: "quick" }));
  const receipt = created.prompt;
  expect(await waitForFile(receipt?.result_path ?? "", WAIT_MS)).toBe(true);
  await quiet(client, created.thread.thread);

  const { lines, exit_code } = await run(["sh", "-c", receipt?.watch_command ?? ""]);

  expect(exit_code).toBe(0);
  expect(lines.some((line) => line.startsWith("turn_ended t0001 success echo: quick"))).toBe(true);
  expect(lines.at(-1)).toBe("idle");
});

test("watch --all prints lines from two threads", async () => {
  rig.hold();
  client = clientFor(rig);
  ok(await client.thread_create({ harness: "echo", name: "left", prompt: "a" }));
  ok(await client.thread_create({ harness: "echo", name: "right", prompt: "b" }));
  const watcher = Bun.spawn([bun(), CLI, "watch", "--all"], {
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

  const { lines } = await run([bun(), CLI, "events", thread, "--replay", "--until-idle"]);

  const printed: unknown[] = lines.map((line) => JSON.parse(line));
  expect(printed).toEqual(expected);
  expect(printed).toContainEqual(
    expect.objectContaining({ kind: "assistant", text: `echo: ${prompt}` }),
  );
});

const fleetNode = (
  tail: string,
  fields: Partial<FleetNode> & Pick<FleetNode, "name" | "harness" | "model" | "created_at">,
): FleetNode => {
  const thread = `01900000-0000-7000-8000-0000${tail}`;
  const machine = fields.machine ?? "build-box";
  return {
    id: `${machine}/${thread}`,
    machine,
    thread,
    cwd: "/w",
    workspace: "/w",
    status: "idle",
    freshness: "live",
    age_s: 0,
    updated_at: fields.created_at,
    turns: 0,
    queued: 0,
    cost_usd: 0,
    tokens: 0,
    origin: {
      by: { kind: "process", id: "process:1@build-box", machine: "build-box" },
      root: `${machine}/${thread}`,
      ancestors: [],
      truncated: false,
      via: "local",
      recorded_at: fields.created_at,
    },
    ancestors: [],
    truncated: false,
    root: `${machine}/${thread}`,
    children: [],
    transport: "local",
    ...fields,
  };
};

test("the fleet renders as machine lines, then each tree under its creator", () => {
  const lead = fleetNode("aaaaaaaa", {
    name: "lead",
    harness: "claude",
    model: "opus",
    reasoning: "high",
    status: "running",
    created_at: "2026-11-24T08:56:00.000Z",
    parent: "session:s1",
    current: { turn_id: "t0002", status: "running", started_at: "2026-11-24T11:47:57.000Z" },
    last: { turn_id: "t0001", status: "success", started_at: "", duration_s: 45, cost_usd: 0.12 },
    children: ["gpu-box/01900000-0000-7000-8000-0000bbbbbbbb"],
  });
  const helper = fleetNode("bbbbbbbb", {
    name: "helper",
    harness: "codex",
    model: "gpt",
    machine: "gpu-box",
    created_at: "2026-11-22T07:00:00.000Z",
    parent: lead.id,
  });
  const solo = fleetNode("cccccccc", {
    name: "solo",
    harness: "echo",
    model: "m1",
    created_at: "2026-11-24T11:59:15.000Z",
  });
  const snapshot: FleetSnapshot = {
    as_of: "2026-11-24T12:00:00.000Z",
    machines: [
      { machine: "build-box", freshness: "live", as_of: "", nodes: 2 },
      {
        machine: "far-box",
        freshness: "unreachable",
        as_of: "",
        nodes: 0,
        error: "device_unavailable: far-box did not answer",
      },
    ],
    nodes: [lead, helper, solo],
    roots: [solo.id],
    external: [
      { id: "session:s1", kind: "omo_session", machine: "build-box", children: [lead.id] },
    ],
  };

  const text = renderFleet(snapshot, { now: Date.parse("2026-11-24T12:00:00.000Z") });

  expect(text).toBe(
    [
      "build-box  live  2 threads",
      "far-box  unreachable  0 threads  device_unavailable: far-box did not answer",
      "session:s1 (omo_session)  @build-box",
      "└─ aaaaaaaa lead  claude/opus:high  running  running for 12m03s  age 3h04m  last success 45s $0.12",
      "   └─ bbbbbbbb helper  codex/gpt  idle  idle  age 2d05h  @gpu-box",
      "cccccccc solo  echo/m1  idle  idle  age 45s  @build-box",
    ].join("\n"),
  );
});

test("fleet --json --local prints a snapshot with one node per thread", async () => {
  ok(await client.thread_create({ harness: "echo", name: "one" }));
  ok(await client.thread_create({ harness: "echo", name: "two" }));

  const { stdout, exit_code } = await run([bun(), CLI, "fleet", "--json", "--local"]);

  expect(exit_code).toBe(0);
  const snapshot: unknown = JSON.parse(stdout);
  expect(snapshot).toMatchObject({ kind: "ok", machines: [{ freshness: "live", nodes: 2 }] });
  expect(snapshot).toHaveProperty("nodes.length", 2);
});

test("fleet --machines with no list exits 2 with the usage", async () => {
  const child = Bun.spawn([bun(), CLI, "fleet", "--machines"], {
    env: testEnv(rig),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stderr, exit_code] = await Promise.all([new Response(child.stderr).text(), child.exited]);

  expect(exit_code).toBe(2);
  expect(stderr).toContain("cli.ts fleet");
});

test("fleet --json without thread tools shows a tools thread as unknown, its unknowns null", async () => {
  await savePointer(join(rig.base, "state"), {
    id: Bun.randomUUIDv7(),
    kind: "omo-threads",
    device: "local",
    harness: "omo",
    name: "kept-elsewhere",
    idempotency_key: "k-tools",
    state: "open",
    last_seen: null,
    thread: "th-7",
  });

  const { stdout } = await run([bun(), CLI, "fleet", "--json", "--local"]);

  const snapshot: unknown = JSON.parse(stdout);
  expect(snapshot).toMatchObject({
    nodes: [
      {
        status: "unknown",
        freshness: "cached",
        model: null,
        cwd: null,
        turns: null,
        queued: null,
        cost_usd: null,
        tokens: null,
      },
    ],
  });
});
