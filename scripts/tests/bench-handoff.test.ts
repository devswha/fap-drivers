import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBench, type Bench } from "../src/conformance/bench.ts";
import { expectOk } from "../src/conformance/clause.ts";
import { childEnv } from "../src/core/env-secrets/env.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { observeWork } from "../src/core/turn-runner/observe-work.ts";
import { isLive, readLock } from "../src/core/process/lock.ts";
import { RESCAN_MS, systemWatching, type Watching } from "../src/core/disk/tail.ts";
import { writersDir } from "../src/core/process/writers.ts";
import { WAIT_MS } from "./support/client.ts";

const GATED = join(import.meta.dir, "support", "gated-runner.ts");

// A runner lets go of its lock before its last look at the queue and takes the lock again for
// what it finds there. A turn result waited on across that handoff is the turn's real result,
// not the moment between the release and the retake.

let root: string | undefined;
let bench: Bench | undefined;

afterEach(async () => {
  if (root !== undefined) {
    writeFileSync(join(root, "finish-close"), "");
    writeFileSync(join(root, "handoff-gate"), "");
  }
  await bench?.close();
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

// The echo driver, whose conversation close waits for `finish` once, after saying `closing`.
const barrierDriver = (dir: string, finish: string, closing: string): string => {
  mkdirSync(dir, { recursive: true });
  const echo = join(import.meta.dir, "support", "echo-driver.ts");
  const files = join(import.meta.dir, "..", "src", "core", "disk", "files.ts");
  writeFileSync(
    join(dir, "echo.ts"),
    [
      `import { driver as echo } from ${JSON.stringify(echo)};`,
      `import { existsSync, writeFileSync } from "node:fs";`,
      `import { waitForFile } from ${JSON.stringify(files)};`,
      "export const driver = (kit) => {",
      "  const made = echo(kit);",
      "  return { ...made, open(context) {",
      "    const conversation = made.open(context);",
      "    return { ...conversation, async close() {",
      "      await conversation.close();",
      `      if (existsSync(${JSON.stringify(finish)})) return;`,
      `      writeFileSync(${JSON.stringify(closing)}, "");`,
      `      await waitForFile(${JSON.stringify(finish)}, 30000);`,
      "    } };",
      "  } };",
      "};",
    ].join("\n"),
  );
  return dir;
};

test("a result waited on across a runner's release and retake is the turn's own", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-handoff-")));
  root = base;
  const finish = join(base, "finish-close");
  const closing = join(base, "closing");
  const gate = join(base, "handoff-gate");
  const drivers = barrierDriver(join(base, "drivers"), finish, closing);
  const opened = openBench(base, "echo", {
    binary: join(import.meta.dir, "support", "fake-echo.ts"),
    state_dir: base,
    env: { FAP_DRIVERS_PATH: drivers },
  });
  bench = opened;
  const created = await opened.client.thread_create({ harness: "echo" });
  const thread = expectOk(created, "thread_create").thread.thread;
  const dir = opened.dir(thread);
  // This test's own runner, holding a barrier after its release; the shipped runner has none.
  const runner = Bun.spawn([process.execPath, GATED, dir, gate], {
    env: childEnv(opened.client.settings.env),
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
  expect(await waitForFile(closing, WAIT_MS)).toBe(true);
  // Queued after the runner's last look at its queue, while its conversation closes.
  expectOk(await opened.client.thread_send({ thread, message: "first" }), "send");

  // The runner lets go of the lock and waits at the gate, before it looks at the queue again.
  writeFileSync(finish, "");
  expect(await waitForFile(`${gate}.released`, WAIT_MS)).toBe(true);
  expect(Number(readFileSync(`${gate}.released`, "utf8"))).toBe(runner.pid);
  expect(await isLive(await readLock(dir))).toBe(false);

  const result = await opened.result(thread, "t0001");

  expect(result?.status).toBe("success");
  writeFileSync(gate, "");
  expect(await runner.exited).toBe(0);
}, 60_000);

// A thread a live writer still holds is not idle; once that writer leaves, the bench's wait
// hears it go, as a follower does, instead of finding out at its next rescan.
test("a bench's idle answers when the last writer leaves, not at its rescan", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-writer-")));
  root = base;
  const finish = join(base, "finish-close");
  writeFileSync(finish, "");
  let watchFires = 0;
  const noRescanWatching: Watching = {
    now: systemWatching.now,
    watch: (path, onChange) =>
      systemWatching.watch(path, () => {
        watchFires += 1;
        onChange();
      }),
    after: (ms, signal) =>
      ms === RESCAN_MS
        ? new Promise<void>((resolve) => {
            if (signal?.aborted === true) resolve();
            else signal?.addEventListener("abort", () => resolve(), { once: true });
          })
        : systemWatching.after(ms, signal),
  };
  const opened = openBench(base, "echo", {
    binary: join(import.meta.dir, "support", "fake-echo.ts"),
    state_dir: base,
    env: { FAP_DRIVERS_PATH: barrierDriver(join(base, "drivers"), finish, join(base, "c")) },
    watching: noRescanWatching,
  });
  bench = opened;
  const created = await opened.client.thread_create({ harness: "echo" });
  const thread = expectOk(created, "thread_create").thread.thread;
  const marker = join(writersDir(opened.dir(thread)), `${process.pid}-held`);
  mkdirSync(writersDir(opened.dir(thread)), { recursive: true });
  writeFileSync(marker, "");
  let answered = false;
  const idle = opened.idle(thread).then((quiet) => {
    answered = true;
    return quiet;
  });
  // The same look the wait took first, taken after it: the writer holds the thread.
  expect((await observeWork(opened.client.settings, opened.dir(thread))).active).toBe(true);
  expect(answered).toBe(false);

  rmSync(marker);
  const quiet = await idle;

  expect(quiet).toBe(true);
  expect(watchFires).toBeGreaterThan(0);
}, 30_000);

test("idle stays blocked without a watch wake when rescan is disabled", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-deaf-")));
  root = base;
  const finish = join(base, "finish-close");
  writeFileSync(finish, "");
  let now = 0;
  const BUDGET_MS = 123;
  // The wait arms its deadline on its own schedule; the test releases it only once it is armed.
  const deadline = Promise.withResolvers<() => void>();
  const deafNoRescan: Watching = {
    now: () => now,
    watch: () => ({ close: () => undefined }),
    after: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted === true) {
          resolve();
          return;
        }
        signal?.addEventListener("abort", () => resolve(), { once: true });
        if (ms === BUDGET_MS) {
          deadline.resolve(() => {
            now = BUDGET_MS;
            resolve();
          });
        }
      }),
  };
  const opened = openBench(base, "echo", {
    binary: join(import.meta.dir, "support", "fake-echo.ts"),
    state_dir: base,
    env: { FAP_DRIVERS_PATH: barrierDriver(join(base, "drivers"), finish, join(base, "c")) },
    wait_ms: BUDGET_MS,
    watching: deafNoRescan,
  });
  bench = opened;
  const created = await opened.client.thread_create({ harness: "echo" });
  const thread = expectOk(created, "thread_create").thread.thread;
  const marker = join(writersDir(opened.dir(thread)), `${process.pid}-held`);
  mkdirSync(writersDir(opened.dir(thread)), { recursive: true });
  writeFileSync(marker, "");
  let answered = false;
  const idle = opened.idle(thread).then((quiet) => {
    answered = true;
    return quiet;
  });
  expect((await observeWork(opened.client.settings, opened.dir(thread))).active).toBe(true);
  rmSync(marker);
  const release = await Promise.race([
    deadline.promise,
    idle.then(() => {
      throw new Error(`idle answered before it armed its ${BUDGET_MS} ms deadline`);
    }),
  ]);
  expect(answered).toBe(false);
  release();
  expect(await idle).toBe(true);
}, 30_000);
