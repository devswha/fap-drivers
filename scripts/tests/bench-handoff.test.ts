import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBench, type Bench } from "../src/conformance/bench.ts";
import { expectOk } from "../src/conformance/clause.ts";
import { childEnv } from "../src/core/env.ts";
import { waitForFile } from "../src/core/files.ts";
import { observeWork } from "../src/core/launch.ts";
import { isLive, readLock } from "../src/core/lock.ts";
import { RESCAN_MS } from "../src/core/tail.ts";
import { writersDir } from "../src/core/writers.ts";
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
  const files = join(import.meta.dir, "..", "src", "core", "files.ts");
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
    env: { OMO_HARNESS_DRIVERS: drivers },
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
  const opened = openBench(base, "echo", {
    binary: join(import.meta.dir, "support", "fake-echo.ts"),
    state_dir: base,
    env: { OMO_HARNESS_DRIVERS: barrierDriver(join(base, "drivers"), finish, join(base, "c")) },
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

  const left = Date.now();
  rmSync(marker);
  const quiet = await idle;

  expect(quiet).toBe(true);
  expect(Date.now() - left).toBeLessThan(RESCAN_MS / 2);
}, 30_000);
