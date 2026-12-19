import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { envCheck } from "../src/core/env-secrets/env-check.ts";
import { eventsFile } from "../src/core/events/events.ts";
import { now, waitForFile, writeJson } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { isAlive, lockPath, processStart } from "../src/core/process/lock.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { openSteer } from "../src/core/thread-store/steers.ts";
import { readSession } from "../src/core/thread-store/store.ts";
import { openTurn, readResult, readTurns, turnFiles } from "../src/core/thread-store/turns.ts";
import { WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const T1 = TurnId("t0001");
const T2 = TurnId("t0002");

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

const launches = () => rig.fake().filter((line) => line.kind === "launch");
const flagOf = (argv: readonly string[], name: string) => argv[argv.indexOf(name) + 1];
const seqs = (dir: string) =>
  readFileSync(eventsFile(dir), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => Reflect.get(Object(JSON.parse(line)), "seq"));
const response = async (dir: string, turn: TurnId) => (await readResult(dir, turn))?.response;
const raw = (dir: string, turn: TurnId) => readFileSync(turnFiles(dir, turn).raw, "utf8");

test("two queued print turns run in order, one child each", async () => {
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "a");
  await rig.queue(dir, "b");

  await runThread(dir);

  expect([await response(dir, T1), await response(dir, T2)]).toEqual(["echo: a", "echo: b"]);
  expect(
    rig
      .fake()
      .filter((line) => line.kind === "stdin")
      .map((line) => line.text),
  ).toEqual(["a", "b"]);
  expect(new Set(launches().map((line) => line.pid)).size).toBe(2);
});

test("two queued rpc turns share one child and each raw file holds only its own frames", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "first");
  await rig.queue(dir, "second");

  await runThread(dir);

  expect([await response(dir, T1), await response(dir, T2)]).toEqual([
    "echo: first",
    "echo: second",
  ]);
  expect(launches()).toHaveLength(1);
  expect(raw(dir, T1)).toContain("echo: first");
  expect(raw(dir, T1)).not.toContain("echo: second");
  expect(raw(dir, T2)).toContain("echo: second");
  expect(raw(dir, T2)).not.toContain("echo: first");
  expect(launches().map((line) => isAlive(line.pid))).toEqual([false]);
});

test("a turn queued with a value its runner was not started with ends in an error and never runs", async () => {
  rig.set("HARNESS_TEST_TOKEN", "one");
  const dir = await rig.thread({ mode: "print" });
  await openTurn(dir, { message: "a", model: "m1", env: envCheck({ HARNESS_TEST_TOKEN: "two" }) });
  await rig.queue(dir, "b");

  await runThread(dir);

  expect(await readResult(dir, T1)).toMatchObject({
    status: "error",
    error: expect.stringContaining("env_changed_while_running"),
  });
  expect(await response(dir, T2)).toBe("echo: b");
  const stdin = rig.fake().filter((line) => line.kind === "stdin");
  expect(stdin.map((line) => line.text)).toEqual(["b"]);
});

test.each([
  ["HARNESS_TEST_TOKEN", "two", "env_changed_while_running"],
  ["ECHO_SECRET_DEMO", "one", "env_scrubbed"],
])("a live child without the steer's %s never applies it", async (name, value, reason) => {
  rig.set(name, "one");
  rig.hold();
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "first");
  const running = runThread(dir);
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const env = envCheck({ [name]: value });
  await openSteer(dir, { target: T1, message: "from another sender", env });
  expect(await waitForFile(turnFiles(dir, T2).receipt, WAIT_MS)).toBe(true);
  rig.release();
  await running;

  expect(await readResult(dir, T1)).toMatchObject({ status: "success", response: "echo: first" });
  expect(await readResult(dir, T2)).toMatchObject({
    status: "error",
    error: expect.stringContaining(`${reason}: `),
  });
});

test("seq is gap-free across two runner lifetimes and a torn last line", async () => {
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "a");
  await runThread(dir);
  appendFileSync(eventsFile(dir), '{"seq":99,"turn_');
  await rig.queue(dir, "b");

  await runThread(dir);

  const stored = seqs(dir);
  expect(stored).toEqual(Array.from({ length: stored.length }, (_, index) => index + 1));
  expect(stored).toHaveLength(12);
});

test("a runner whose reserved generation was taken over starts no work", async () => {
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "a");
  await writeJson(lockPath(dir, 1), { at: "2026-11-23T00:00:00.000Z", launcher: process.pid });
  const started_at = await processStart(process.pid);
  await writeJson(lockPath(dir, 2), { at: now(), pid: process.pid, started_at });

  await runThread(dir, { generation: 1 });

  expect(launches()).toHaveLength(0);
  expect((await readTurns(dir)).states.map((state) => state.status)).toEqual(["queued"]);
});

test("an rpc session named only by a query after ready is stored while the first turn runs", async () => {
  const dir = await rig.thread({ mode: "rpc-queried" });
  rig.hold();
  await rig.queue(dir, "a");
  const running = runThread(dir);
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  expect(await waitForFile(join(dir, "session.json"), WAIT_MS)).toBe(true);
  const stored = await readSession(dir);
  const ended = existsSync(turnFiles(dir, T1).result);
  rig.release();
  await running;

  expect([typeof stored?.id, ended]).toEqual(["string", false]);
  expect(await response(dir, T1)).toBe("echo: a");
});

test("a second runner lifetime launches with the same context and the stored session", async () => {
  const dir = await rig.thread({ mode: "print", context: "read the memory index" });
  await rig.queue(dir, "a");
  await runThread(dir);
  await rig.queue(dir, "b");

  await runThread(dir);

  const [first, second] = launches().map((line) => line.argv);
  const session = JSON.parse(readFileSync(`${dir}/session.json`, "utf8")).id;
  expect(flagOf(first ?? [], "--context")).toBe("read the memory index");
  expect(first).not.toContain("--resume");
  expect(flagOf(second ?? [], "--context")).toBe("read the memory index");
  expect(flagOf(second ?? [], "--resume")).toBe(session);
});

test("an rpc turn after a model change runs on a new child that resumes the session", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "a", "m1");
  await rig.queue(dir, "b", "m2");

  await runThread(dir);

  const [first, second] = launches();
  const session = JSON.parse(readFileSync(`${dir}/session.json`, "utf8")).id;
  expect(first?.pid).not.toBe(second?.pid);
  expect(flagOf(second?.argv ?? [], "--model")).toBe("m2");
  expect(flagOf(second?.argv ?? [], "--resume")).toBe(session);
  expect(launches().map((line) => isAlive(line.pid))).toEqual([false, false]);
});
