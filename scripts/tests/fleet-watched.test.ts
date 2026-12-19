import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Harness } from "../sdk.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { watchPaths } from "../src/core/disk/tail.ts";
import type { Liveness } from "../src/core/process/process-identity.ts";
import { liveWatchers, watchersDir } from "../src/core/process/watchers.ts";
import { clientFor, ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { BUN, CLI } from "./support/cli-run.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { readUntil } from "./support/stream.ts";

// A fleet row says how many live processes follow its thread's events, and a watcher that died
// is never counted.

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

const dirOf = (thread: string) => threadPath(join(rig.base, "state"), ThreadId(thread));
const markers = (thread: string): string[] => {
  const dir = watchersDir(dirOf(thread));
  return existsSync(dir) ? readdirSync(dir) : [];
};

// Whole markers only: a marker is written under a draft name and renamed, and a draft is no watcher.
const whole = (thread: string): string[] =>
  markers(thread).filter((name) => name.endsWith(".json"));

// A watcher marks itself once it waits for the thread's next change: resolves when the thread
// has `count` whole markers, woken by the folder watch, within a bounded time.
const untilMarkers = async (thread: string, count: number): Promise<void> => {
  const dir = watchersDir(dirOf(thread));
  const deadline = Date.now() + WAIT_MS;
  while (whole(thread).length !== count) {
    if (Date.now() > deadline) throw new Error(`${thread} never had ${count} watcher markers`);
    const changes = watchPaths([dirname(dirname(dir)), dirname(dir), dir]);
    try {
      if (whole(thread).length !== count) await changes.next();
    } finally {
      changes.close();
    }
  }
};

const watchedOf = async (thread: string) =>
  ok(await client.fleet({ machines: "local" })).nodes.find((node) => node.thread === thread)
    ?.watched;

// A live SDK stream of the thread, past its cursor; `end` stops it and waits until it has ended.
const follow = async (thread: string, markersThen: number) => {
  const stop = new AbortController();
  const stream = client.subscribe({ thread, signal: stop.signal })[Symbol.asyncIterator]();
  await stream.next();
  const waiting = stream.next();
  await untilMarkers(thread, markersThen);
  return {
    end: async () => {
      stop.abort();
      if ((await waiting).done) return;
      while (!(await stream.next()).done);
    },
  };
};

const idleThread = async (): Promise<string> => {
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "a" })).thread;
  await quiet(client, thread);
  return thread;
};

const cliWatch = (args: readonly string[]) =>
  Bun.spawn([BUN, CLI, "watch", ...args], {
    env: testEnv(rig),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });

test("an unwatched thread reads zero, and each live SDK stream counts until it ends", async () => {
  const thread = await idleThread();
  expect(await watchedOf(thread)).toBe(0);

  const first = await follow(thread, 1);
  const second = await follow(thread, 2);
  const both = await watchedOf(thread);
  await first.end();
  const one = await watchedOf(thread);
  await second.end();

  expect(both).toBe(2);
  expect(one).toBe(1);
  expect(await watchedOf(thread)).toBe(0);
  expect(markers(thread)).toEqual([]);
});

test("cli.ts watch counts while it follows and drops its marker when it ends or is stopped", async () => {
  const thread = await idleThread();
  const ended = cliWatch([thread, "--from", "t0001"]);
  expect(await ended.exited).toBe(0);
  expect(markers(thread)).toEqual([]);

  const watcher = cliWatch([thread, "--from", "t0001", "--follow"]);
  await readUntil(watcher.stdout, (text) => text.includes("turn_ended"));
  await untilMarkers(thread, 1);
  const following = await watchedOf(thread);
  watcher.kill("SIGTERM");
  await watcher.exited;

  expect(following).toBe(1);
  expect(markers(thread)).toEqual([]);
  expect(await watchedOf(thread)).toBe(0);
});

test("a killed watcher's marker is not counted and is cleared by the next count", async () => {
  const thread = await idleThread();
  const watcher = cliWatch([thread, "--from", "t0001", "--follow"]);
  await readUntil(watcher.stdout, (text) => text.includes("turn_ended"));
  await untilMarkers(thread, 1);
  watcher.kill("SIGKILL");
  await watcher.exited;
  const left = markers(thread);

  expect(left).toHaveLength(1);
  expect(await watchedOf(thread)).toBe(0);
  expect(markers(thread)).toEqual([]);
});

test("watch --all counts on every thread it follows and lets go when stopped", async () => {
  rig.hold();
  client = clientFor(rig);
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "a" })).thread;
  const watcher = cliWatch(["--all"]);
  await readUntil(watcher.stdout, (text) => text.includes("turn_started"));
  await untilMarkers(thread, 1);
  const following = await watchedOf(thread);
  rig.release();
  watcher.kill("SIGTERM");
  await watcher.exited;

  expect(following).toBe(1);
  expect(markers(thread)).toEqual([]);
});

// A marker's process judged through an injected start reader, so each identity branch is the same
// on every platform: a different start is another process, an unreadable one proves nothing.
const MARKED = "boot:00000000-0000-4000-8000-000000000000:100";
const readerOf = (start: string | undefined): Liveness => ({
  alive: () => true,
  startedAt: () => Promise.resolve(start),
  now: Date.now,
});
const markAs = (thread: string, pid: number) => {
  const dir = watchersDir(dirOf(thread));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${pid}-marker.json`), JSON.stringify({ pid, started: MARKED }));
};

test("a marker whose pid now runs another process is not a watcher, and is removed", async () => {
  const thread = await idleThread();
  markAs(thread, 424242);

  const reused = await liveWatchers(dirOf(thread), readerOf(MARKED.replace(/:100$/, ":200")));

  expect(reused).toBe(0);
  expect(markers(thread)).toEqual([]);
});

test("a marker whose process start cannot be read is kept and counted, never taken for gone", async () => {
  const thread = await idleThread();
  markAs(thread, 424242);

  expect(await liveWatchers(dirOf(thread), readerOf(undefined))).toBe(1);
  expect(await liveWatchers(dirOf(thread), readerOf(MARKED))).toBe(1);
  expect(markers(thread)).toEqual(["424242-marker.json"]);
});

test("what a killed writer leaves, a torn marker or a draft, is never counted and is removed", async () => {
  const thread = await idleThread();
  const exited = Bun.spawn(["true"]);
  await exited.exited;
  const dir = watchersDir(dirOf(thread));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${exited.pid}-torn.json`), "");
  writeFileSync(join(dir, `${exited.pid}-draft.json.${exited.pid}.x.tmp`), "{");

  expect(await liveWatchers(dirOf(thread))).toBe(0);
  expect(markers(thread)).toEqual([]);
});
