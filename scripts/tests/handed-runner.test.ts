import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { envCheck } from "../src/core/env-secrets/env-check.ts";
import { now, readJson, writeJson } from "../src/core/disk/files.ts";
import { ensureRunner } from "../src/core/turn-runner/launch.ts";
import { admitRunner, lockPath, processStart, readLock } from "../src/core/process/lock.ts";
import { identify } from "../src/core/process/process-identity.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { ThreadId, TurnId } from "../src/core/primitives/ids.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { readResult } from "../src/core/thread-store/turns.ts";
import { ok, quiet, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { endProcess, seenToExit } from "./support/rig-runners.ts";

// What a runner says about itself never carries a handed value: a driver that cannot open the
// thread with what it was given fails the turn it was started for, with the value hidden, and
// nothing raw reaches runner.log. A launcher counts a seat as acknowledgement only while the
// runner holding it lives: a seat left by a process already gone, with no result, takes nothing.

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

const NAME = "HARNESS_TEST_COLOR";
const VALUE = "synthetic-handed-value-7f3a";
const ECHO = join(import.meta.dir, "support", "echo-driver.ts");
const LOCK = join(import.meta.dir, "..", "src", "core", "process", "lock.ts");
const FILES = join(import.meta.dir, "..", "src", "core", "disk", "files.ts");
const real = Bun.which("bun") ?? process.execPath;

const awaitRunnerExit = async (dir: string): Promise<void> => {
  const pid = (await readLock(dir))?.pid;
  if (pid === undefined) throw new Error(`no runner PID at ${dir}`);
  expect(seenToExit(pid)).toBe(true);
};

// A create made by a process of its own with `bin` first on its PATH, as a device CLI is.
const createFrom = async (bin: string, harness: string): Promise<unknown> => {
  const caller = join(rig.base, `caller-${harness}.ts`);
  writeFileSync(
    caller,
    [
      `import { connect } from ${JSON.stringify(join(import.meta.dir, "..", "sdk.ts"))};`,
      `const client = connect({ env: { ...process.env, ${NAME}: ${JSON.stringify(VALUE)} }, home: ${JSON.stringify(rig.base)} });`,
      `console.log(JSON.stringify(await client.thread_create({ harness: ${JSON.stringify(harness)}, prompt: "hello" })));`,
    ].join("\n"),
  );
  const env = { ...testEnv(rig), PATH: `${bin}:${process.env["PATH"] ?? ""}` };
  const child = Bun.spawn([real, caller], { env, stdout: "pipe", stderr: "inherit" });
  const made: unknown = JSON.parse(await new Response(child.stdout).text());
  await child.exited;
  return made;
};

test("a driver that cannot open with a handed value fails its turn with the value hidden, runner.log included", async () => {
  const env = testEnv(rig);
  writeFileSync(
    join(env["FAP_DRIVERS_PATH"] ?? "", "bad-open.ts"),
    [
      `import { printSpec } from ${JSON.stringify(ECHO)};`,
      "export const driver = (kit) => ({",
      `  ...kit.printDriver(printSpec("bad-open")),`,
      "  open(context) {",
      `    const value = context.env[${JSON.stringify(NAME)}] ?? "";`,
      // Cut across two writes, and once past the process's own stderr stream.
      "    process.stderr.write(`setting ${value.slice(0, 9)}`);",
      "    process.stderr.write(`${value.slice(9)}\\n`);",
      `    require("node:fs").writeSync(2, value);`,
      `    throw new RangeError("unsupported setting " + value);`,
      "  },",
      "});",
    ].join("\n"),
  );
  const handed = connect({ env: { ...env, [NAME]: VALUE }, home: rig.base });
  const plain = connect({ env, home: rig.base });

  const { thread } = ok(
    await handed.thread_create({ harness: "bad-open", prompt: "hello" }),
  ).thread;
  await quiet(plain, thread);
  const read = ok(await plain.thread_read({ thread }));
  const dir = threadPath(plain.settings.stateDir, ThreadId(thread));
  await awaitRunnerExit(dir);
  const log = existsSync(join(dir, "runner.log"))
    ? readFileSync(join(dir, "runner.log"), "utf8")
    : "";
  const kept = readdirSync(join(dir, "turns", "t0001"))
    .map((name) => readFileSync(join(dir, "turns", "t0001", name), "utf8"))
    .join("\n");

  expect((await readResult(dir, TurnId("t0001")))?.status).toBe("error");
  expect(JSON.stringify(read)).toContain("unsupported setting");
  expect(JSON.stringify(read)).not.toContain(VALUE);
  expect(log).toContain("setting <handed value>");
  expect(log).not.toContain(VALUE);
  expect(kept).not.toContain(VALUE);
});

test("a handed runner's initial native diagnostic has no durable destination", async () => {
  const bin = join(rig.base, "startup-bin");
  mkdirSync(bin);
  const observed = join(rig.base, "started");
  writeFileSync(
    join(bin, "bun"),
    `#!/bin/sh\ncase "$*" in *runner.ts*) printf 'startup diagnostic\\n' >&2; touch '${observed}';; esac\nexec '${real}' "$@"\n`,
  );
  chmodSync(join(bin, "bun"), 0o755);
  const made = await createFrom(bin, "echo");
  expect(made).toMatchObject({ kind: "ok" });
  const plain = connect({ env: testEnv(rig), home: rig.base });
  const [row] = ok(await plain.thread_list()).threads;
  if (row === undefined) throw new Error("missing created thread");
  await quiet(plain, row.thread);
  expect(existsSync(observed)).toBe(true);
  const dir = threadPath(plain.settings.stateDir, ThreadId(row.thread));
  await awaitRunnerExit(dir);
  const path = join(dir, "runner.log");
  expect(existsSync(path) ? readFileSync(path, "utf8") : "").not.toContain("startup diagnostic");
});

test("a schema load failure after seating settles queued work and releases the generation", async () => {
  const dir = await rig.thread({ mode: "print" });
  const record = join(dir, "thread.json");
  const schema = join(dir, "schema.json");
  writeFileSync(schema, "{");
  await writeJson(record, { ...(await readJson(record)), json_schema_path: schema });
  const { turn_id } = await rig.queue(dir, "hello");
  await runThread(dir);
  expect(await readResult(dir, turn_id)).toMatchObject({ status: "error" });
  expect((await readLock(dir))?.released_at).toBeString();
});

for (const state of ["unknown identity", "incompatible environment"] as const) {
  test(`an existing holder with ${state} cannot acknowledge a posted turn`, async () => {
    const dir = await rig.thread({ mode: "print" });
    const { turn_id } = await rig.queue(dir, "color");
    const env = envCheck({ [NAME]: state === "unknown identity" ? VALUE : "other-setting" });
    const started_at = state === "unknown identity" ? undefined : await processStart(process.pid);
    const holder = {
      pid: process.pid,
      ...(started_at === undefined ? {} : { started_at }),
      at: now(),
      env,
    };
    await writeJson(lockPath(dir, 1), holder);
    expect(await admitRunner(dir, 1, holder)).toBe(true);
    const client = connect({ env: { ...testEnv(rig), [NAME]: VALUE } });
    const reason = await ensureRunner(client.settings, dir, turn_id).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(reason).toMatchObject({
      body: { details: { reason: "env_not_applied", names: [NAME] } },
    });
    expect(existsSync(join(dir, "turns", turn_id, "request.json"))).toBe(false);
    expect((await readLock(dir))?.released_at).toBeUndefined();
  });
}

test("a seat its runner released, while that runner still lives, is no acknowledgement: the create is refused by name", async () => {
  const bin = join(rig.base, "released-seat-bun");
  mkdirSync(bin);
  const gate = join(rig.base, "released-gate");
  const pidFile = join(rig.base, "released-seat.pid");
  // The runner takes its handover, lets its generation go, then sits, and lives on until the test
  // is done with the create: its seat is never live and unreleased at once, so only the release
  // tells the launcher it took nothing.
  const runner = join(rig.base, "released-seat-runner.ts");
  writeFileSync(
    runner,
    [
      `import { admitRunner, releaseLock } from ${JSON.stringify(LOCK)};`,
      `import { waitForFile } from ${JSON.stringify(FILES)};`,
      "const [, threadDir = '', generation = '0'] = process.argv.slice(2);",
      "await Bun.stdin.text();",
      `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      "const lock = { at: new Date().toISOString(), pid: process.pid };",
      "await releaseLock(threadDir, Number(generation), lock);",
      "await admitRunner(threadDir, Number(generation), lock);",
      `await waitForFile(${JSON.stringify(gate)}, 120000);`,
      "process.exit(0);",
    ].join("\n"),
  );
  writeFileSync(
    join(bin, "bun"),
    `#!/bin/sh\ncase "$*" in *runner.ts*) exec '${real}' '${runner}' "$@";; esac\nexec '${real}' "$@"\n`,
  );
  chmodSync(join(bin, "bun"), 0o755);

  const made = await createFrom(bin, "echo");
  const pid = Number(readFileSync(pidFile, "utf8"));
  writeFileSync(gate, "");

  try {
    expect(seenToExit(pid)).toBe(true);
    expect(made).toMatchObject({
      kind: "error",
      error: { details: { reason: "env_not_applied", names: [NAME] } },
    });
    expect(await identify(pid, undefined)).toBe("gone");
  } finally {
    // The RED path still owns the runner; a failing assertion may not leave it behind.
    if ((await identify(pid, undefined)) !== "gone") endProcess(pid);
  }
}, 60_000);

test("a seat whose process is already gone, with no result, is no acknowledgement: the create is refused by name", async () => {
  const bin = join(rig.base, "gone-seat-bun");
  mkdirSync(bin);
  // The runner takes its handover, then sits with the pid of a process that has already exited,
  // and ends without working: the seat is there, its holder never was alive to run anything.
  const runner = join(rig.base, "gone-seat-runner.ts");
  const posted = join(rig.base, "posted-slot");
  const pidFile = join(rig.base, "gone-seat.pid");
  writeFileSync(
    runner,
    [
      `import { admitRunner } from ${JSON.stringify(LOCK)};`,
      "const [, threadDir = '', generation = '0'] = process.argv.slice(2);",
      "await Bun.stdin.text();",
      `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `const request = require("node:path").join(threadDir, "turns", "t0001", "request.json");`,
      `if (require("node:fs").existsSync(request)) require("node:fs").writeFileSync(${JSON.stringify(posted)}, request);`,
      "const gone = Bun.spawn(['true']);",
      "await gone.exited;",
      "await admitRunner(threadDir, Number(generation), { at: new Date().toISOString(), pid: gone.pid });",
      "process.exit(78);",
    ].join("\n"),
  );
  writeFileSync(
    join(bin, "bun"),
    `#!/bin/sh\ncase "$*" in *runner.ts*) exec '${real}' '${runner}' "$@";; esac\nexec '${real}' "$@"\n`,
  );
  chmodSync(join(bin, "bun"), 0o755);

  const made = await createFrom(bin, "echo");
  expect(seenToExit(Number(readFileSync(pidFile, "utf8")))).toBe(true);

  expect(made).toMatchObject({
    kind: "error",
    error: { details: { reason: "env_not_applied", names: [NAME] } },
  });
  expect(existsSync(readFileSync(posted, "utf8"))).toBe(false);
});
