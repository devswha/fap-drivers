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

for (const fails of [false, true]) {
  test(`live registration calls the action once and joins the observer (failure: ${fails})`, async () => {
    const child = Bun.spawn([process.execPath, "-e", "await Bun.stdin.text()"], { stdin: "pipe" });
    let calls = 0;
    try {
      const witnessed = exitedPid(child.pid, () => {
        calls += 1;
        if (fails) throw new Error("action failed");
        child.kill();
      });
      if (fails) await expect(witnessed).rejects.toThrow("action failed");
      else await witnessed;
      expect(calls).toBe(1);
    } finally {
      child.kill();
      await child.exited;
    }
  });
}
