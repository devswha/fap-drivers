import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { readJson, waitForFile } from "../src/core/disk/files.ts";
import { ThreadId, TurnId } from "../src/core/primitives/ids.ts";
import { observeWork } from "../src/core/turn-runner/observe-work.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { watchPaths } from "../src/core/disk/tail.ts";
import { readTurns, turnFiles } from "../src/core/thread-store/turns.ts";
import { otherWriters } from "../src/core/process/writers.ts";
import { ok, quiet, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The completion barrier (core/process/writers.ts), writer by writer: each writer process is paused at a
// step after it read the thread, while other processes finish all the work. No reader may see
// the thread idle until the paused writer is done, and once idle nothing that could write is left.

const PAUSE = join(import.meta.dir, "support", "pause-at.ts");
const WRITER = join(import.meta.dir, "support", "writer-call.ts");
const GATED = join(import.meta.dir, "support", "gated-runner.ts");
const BUN = process.execPath;

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig({ detect: true });
  client = connect({ env: testEnv(rig), home: rig.base });
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

type Paused = { readonly gate: string; readonly done: Promise<string> };

// Starts one SDK call in its own process, held once at `at` (pause-at.ts), and waits for the hold.
const pausedCall = async (
  at: string,
  op: string,
  params: object,
  inside = false,
): Promise<Paused> => {
  const gate = join(rig.base, `gate-${Bun.randomUUIDv7()}`);
  const env = {
    ...testEnv(rig),
    PAUSE_AT: at,
    PAUSE_GATE: gate,
    ...(inside && { PAUSE_INSIDE: "1" }),
  };
  const child = Bun.spawn([BUN, "--preload", PAUSE, WRITER, rig.base, op, JSON.stringify(params)], {
    env,
    stdout: "pipe",
    stderr: "inherit",
  });
  const done = (async () => {
    const out = await new Response(child.stdout).text();
    await child.exited;
    return out;
  })();
  expect(await waitForFile(`${gate}.reached`, WAIT_MS)).toBe(true);
  return { gate, done };
};

const release = async (paused: Paused): Promise<string> => {
  writeFileSync(paused.gate, "");
  return paused.done;
};

// Waits, on the thread's own changes, until no runner holds it.
const untilNoRunner = async (dir: string): Promise<void> => {
  const changes = watchPaths([dir, join(dir, "turns")]);
  try {
    while ((await readTurns(dir)).live) await changes.next();
  } finally {
    changes.close();
  }
};

const generations = (dir: string): number =>
  readdirSync(dir).filter((name) => /^runner\.\d+\.json$/.test(name)).length;

// The paused writer done, a reader sees idle, and nothing that could write is left.
const settledAfter = async (dir: string, thread: string): Promise<void> => {
  const kinds = await quiet(client, thread);
  expect(kinds.at(-1)).toBe("idle");
  expect((await readTurns(dir)).live).toBe(false);
  expect(await otherWriters(dir)).toBe(false);
};

test("a follow-up sender held before it starts a runner keeps the thread from reading idle", async () => {
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "a" })).thread;
  await quiet(client, thread);
  const dir = threadPath(client.settings.stateDir, thread);

  const paused = await pausedCall("turn-runner/launch.ts:ensureRunner", "thread_send", {
    thread,
    message: "b",
  });
  await observeWork(client.settings, dir);
  expect(await waitForFile(turnFiles(dir, TurnId("t0002")).result, WAIT_MS)).toBe(true);
  await untilNoRunner(dir);
  const held = (await observeWork(client.settings, dir)).active;
  const before = generations(dir);
  expect(await release(paused)).toContain('"turn_id":"t0002"');

  expect(held).toBe(true);
  expect(generations(dir)).toBeGreaterThanOrEqual(before);
  await settledAfter(dir, thread);
}, 30_000);

test("a keyed steer held before it records its key keeps the thread from reading idle", async () => {
  rig.hold();
  client = connect({ env: testEnv(rig), home: rig.base });
  const dir = await rig.thread({ mode: "rpc" });
  const thread = basename(dir);
  ok(await client.thread_send({ thread, message: "first" }));
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const paused = await pausedCall("receipts/idempotency.ts:remember", "thread_send", {
    thread,
    message: "steered",
    delivery: "steer",
    idempotency_key: "one",
  });
  rig.release();
  expect(await waitForFile(turnFiles(dir, TurnId("t0001")).result, WAIT_MS)).toBe(true);
  await untilNoRunner(dir);
  const held = (await observeWork(client.settings, dir)).active;
  await release(paused);

  expect(held).toBe(true);
  const receipts = join(client.settings.stateDir, "idempotency");
  expect(
    await Promise.all(readdirSync(receipts).map((file) => readJson(join(receipts, file)))),
  ).toEqual([expect.objectContaining({ thread, turn_id: "t0002" })]);
  await settledAfter(dir, thread);
}, 30_000);

test("a keyed create held before it records its key keeps its thread from reading idle", async () => {
  const paused = await pausedCall("receipts/idempotency.ts:remember", "thread_create", {
    harness: "echo",
    prompt: "made",
    idempotency_key: "k",
  });
  const [thread] = readdirSync(join(client.settings.stateDir, "threads"));
  if (thread === undefined) throw new Error("the create left no thread folder");
  const dir = threadPath(client.settings.stateDir, ThreadId(thread));
  expect(await waitForFile(turnFiles(dir, TurnId("t0001")).result, WAIT_MS)).toBe(true);
  await untilNoRunner(dir);
  const held = (await observeWork(client.settings, dir)).active;
  await release(paused);

  expect(held).toBe(true);
  await settledAfter(dir, thread);
}, 30_000);

test("a reader held after it registered to start a runner keeps the thread from reading idle, and starts none once served", async () => {
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "queued");
  const thread = basename(dir);

  const paused = await pausedCall("process/writers.ts:asWriter", "events", { thread }, true);
  await observeWork(client.settings, dir);
  expect(await waitForFile(turnFiles(dir, TurnId("t0001")).result, WAIT_MS)).toBe(true);
  await untilNoRunner(dir);
  const held = (await observeWork(client.settings, dir)).active;
  const before = generations(dir);
  const kinds = await release(paused);

  expect(held).toBe(true);
  expect(kinds).toContain('"idle"');
  expect(generations(dir)).toBe(before);
  await settledAfter(dir, thread);
}, 30_000);

test("a runner between its release and its retake keeps the thread from reading idle", async () => {
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "handed off");
  const gate = join(rig.base, "handoff-gate");
  const runner = Bun.spawn([BUN, GATED, dir, gate], { env: testEnv(rig), stdout: "ignore" });
  expect(await waitForFile(`${gate}.released`, WAIT_MS)).toBe(true);

  const lockLive = (await readTurns(dir)).live;
  const held = (await observeWork(client.settings, dir)).active;
  writeFileSync(gate, "");
  await runner.exited;

  expect([lockLive, held]).toEqual([false, true]);
  expect(existsSync(turnFiles(dir, TurnId("t0001")).result)).toBe(true);
  await settledAfter(dir, basename(dir));
}, 30_000);
