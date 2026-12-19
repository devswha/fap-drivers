import { expect, test } from "bun:test";
import { exitedPid } from "./support/exit-witness.ts";

test("an already reaped process cannot satisfy a live exit barrier", async () => {
  const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
  await child.exited;
  // A passive check still accepts an exit that already happened.
  await exitedPid(child.pid);
  let released = false;
  await expect(
    exitedPid(child.pid, () => {
      released = true;
    }),
  ).rejects.toThrow("not armed");
  expect(released).toBe(false);
});
