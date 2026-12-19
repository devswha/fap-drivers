import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { safeSignal } from "./support/safe-signal.ts";

test("the PID guard refuses every unsafe PID and sends nothing", () => {
  const kill = spyOn(process, "kill").mockImplementation(() => true);
  try {
    for (const pid of [0, 1, -1, 1.5, Number.NaN, "12"]) {
      for (const scope of ["process", "group"]) {
        expect(() => Reflect.apply(safeSignal, undefined, [pid, "SIGTERM", scope])).toThrow(
          RangeError,
        );
      }
    }
    expect(kill).not.toHaveBeenCalled();
  } finally {
    kill.mockRestore();
  }
});

test("the PID guard signals a real child", async () => {
  const child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  expect(safeSignal(child.pid, "SIGTERM")).toBe(true);
  await child.exited;
  expect(child.signalCode).toBe("SIGTERM");
});

test("test code cannot bypass the PID guard with a raw kill", () => {
  const root = join(import.meta.dir, "..");
  const calls = String.raw`process\.kill[[:space:]]*\(|p?kill[[:space:]]+-9|["']p?kill["'][[:space:]]*,[[:space:]]*["']-9["']`;
  const found = Bun.spawnSync(
    ["grep", "-rEn", "--exclude=safe-signal.test.ts", "-e", calls, "tests"],
    { cwd: root, env: process.env, stdout: "pipe", stderr: "pipe" },
  );
  const unguarded = found.stdout
    .toString()
    .trim()
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("tests/support/safe-signal.ts:"));
  expect(found.stderr.toString()).toBe("");
  expect([0, 1]).toContain(found.exitCode);
  expect(unguarded).toEqual([]);
});
