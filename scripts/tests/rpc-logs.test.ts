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
import type { SpawnCommand } from "../src/driver/contract.ts";
import { bunBinary } from "../src/core/env.ts";
import { TurnId } from "../src/core/ids.ts";
import { spawnFor, type Lifetime } from "../src/core/lifetime.ts";
import { turnFiles } from "../src/core/turns.ts";
import { kit } from "../src/driver/kit.ts";
import { driver as echo } from "./support/echo-driver.ts";

// A conversation child's own log: one name per spawn, even for two children of one runner that
// start in the same millisecond, and nothing left once the tail has copied its lines into the
// open turn's raw record.

const T1 = TurnId("t0001");

const lifetimeIn = (threadDir: string): Lifetime => ({
  env: {},
  handed: {},
  threadDir,
  driver: echo(kit),
  log: { append: () => undefined },
  killAfterMs: 10_000,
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
