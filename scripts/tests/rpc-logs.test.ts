import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SpawnCommand } from "../src/driver-kit/contract.ts";
import { systemChecks } from "../src/core/checks/check-exec.ts";
import { signalGroup } from "../src/core/process/group-ending.ts";
import { bunBinary } from "../src/core/env-secrets/env.ts";
import { hasCode } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { killChildren, spawnFor, type Lifetime } from "../src/core/turn-runner/lifetime.ts";
import { isAlive } from "../src/core/process/lock.ts";
import { turnFiles } from "../src/core/thread-store/turns.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { driver as echo } from "./support/echo-driver.ts";

// A conversation child's own log: one name per spawn, even for two children of one runner that
// start in the same millisecond, and nothing left once the tail has copied its lines into the
// open turn's raw record.

const T1 = TurnId("t0001");

const lifetimeIn = (threadDir: string): Lifetime => ({
  env: {},
  machine: "test-machine",
  handed: {},
  threadDir,
  driver: echo(kit),
  log: { append: () => undefined, end: () => false },
  killAfterMs: 10_000,
  checks: systemChecks,
  children: new Set(),
  turn: T1,
  setLock: () => undefined,
  release: async () => undefined,
});

const step = (text: string, cwd: string): SpawnCommand => ({
  argv: [bunBinary(), "-e", `console.log(${JSON.stringify(text)})`],
  scope: "conversation",
  cwd,
  env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin" },
  stdin: { kind: "ignore" },
});

test("two conversation children get distinct logs, removed once copied into the turn", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-logs-")));
  mkdirSync(turnFiles(base, T1).dir, { recursive: true });
  const lifetime = lifetimeIn(base);
  const first = spawnFor(lifetime, step("rpc log one", base), T1);
  const second = spawnFor(lifetime, step("rpc log two", base), T1);

  await Promise.all([first.exited, second.exited, first.drained, second.drained]);

  // Both logs are spent once copied; an empty stderr log would only pile up, one per relay step.
  expect(readdirSync(join(base, "rpc"))).toEqual([]);
  // A step reads its stderr after it exits, which may be after its empty log is gone.
  expect(await first.stderr()).toBe("");
  const raw = readFileSync(turnFiles(base, T1).raw, "utf8");
  expect(raw).toContain("rpc log one");
  expect(raw).toContain("rpc log two");
  rmSync(base, { recursive: true, force: true });
  expect(existsSync(base)).toBe(false);
});

test("once killChildren returns, no child of the runner still has a log to remove", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-logs-")));
  mkdirSync(turnFiles(base, T1).dir, { recursive: true });
  const lifetime = lifetimeIn(base);
  const child = spawnFor(lifetime, step("spent", base), T1);

  // The child has exited on its own, as a relay step does, before the runner ends its children;
  // what the runner does to the folder after this is done before it lets go of the lock.
  await child.exited;
  await killChildren(lifetime);

  expect(readdirSync(join(base, "rpc"))).toEqual([]);
  expect(lifetime.children.size).toBe(0);
  rmSync(base, { recursive: true, force: true });
});

test("a child whose line could not be copied stays the runner's until teardown kills it", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-logs-")));
  // The turn's raw record is a folder, so copying the child's line into it fails.
  mkdirSync(turnFiles(base, T1).raw, { recursive: true });
  let copying = (): void => undefined;
  const copied = new Promise<void>((resolve) => {
    copying = resolve;
  });
  const lifetime: Lifetime = {
    ...lifetimeIn(base),
    get turn() {
      copying();
      return T1;
    },
  };
  const blocked: SpawnCommand = {
    ...step("unspent", base),
    argv: [bunBinary(), "-e", 'console.log("unspent"); await Bun.stdin.text()'],
    stdin: { kind: "pipe" },
  };
  const child = spawnFor(lifetime, blocked, T1);
  try {
    await copied;
    // Whatever the failed copy settles on its own is settled before the next macrotask.
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect(lifetime.children.has(child)).toBe(true);
    const teardown = await killChildren(lifetime).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(hasCode(teardown, "EISDIR")).toBe(true);
    expect(isAlive(child.pid)).toBe(false);
    // Output that never reached the turn is not spent, so its log stays.
    expect(readdirSync(join(base, "rpc")).filter((name) => name.endsWith(".ndjson"))).toHaveLength(
      1,
    );
  } finally {
    signalGroup(child.pid, "SIGKILL");
    await child.exited;
    rmSync(base, { recursive: true, force: true });
  }
});

test("a conversation child's stderr log stays when the child wrote to it", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-logs-")));
  mkdirSync(turnFiles(base, T1).dir, { recursive: true });
  const loud = { ...step("x", base), argv: [bunBinary(), "-e", 'console.error("why it failed")'] };
  const child = spawnFor(lifetimeIn(base), loud, T1);

  await Promise.all([child.exited, child.drained]);

  const names = readdirSync(join(base, "rpc"));
  expect(names).toHaveLength(1);
  expect(readFileSync(join(base, "rpc", names[0] ?? ""), "utf8")).toContain("why it failed");
  rmSync(base, { recursive: true, force: true });
});
