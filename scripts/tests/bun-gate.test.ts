import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { armBunGate } from "./support/bun-gate.ts";
import { reached } from "./support/call-gate.ts";

// A release given before the held wrapper opened its fifo, and one given while it waits on it,
// both let it go on: the gate never depends on which of the two came first.
const held = async (releaseFirst: boolean): Promise<number> => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "omo-harness-bun-gate-")));
  try {
    const gate = armBunGate(base);
    const runner = join(base, "runner.ts");
    writeFileSync(runner, "process.exit(0);\n");
    if (releaseFirst) gate.open();
    const wrapper = Bun.spawn([join(base, "bun-gate", "bun"), runner], {
      stdout: "ignore",
      stderr: "ignore",
    });
    await reached(gate.reached);
    if (!releaseFirst) gate.open();
    return await wrapper.exited;
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
};

test("a release before the held runner opens its fifo still lets it go on", async () => {
  expect(await held(true)).toBe(0);
}, 10_000);

test("a release while the held runner waits lets it go on", async () => {
  expect(await held(false)).toBe(0);
}, 10_000);
