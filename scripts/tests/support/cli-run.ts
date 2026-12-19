import { join } from "node:path";
import { testEnv } from "./client.ts";
import type { Rig } from "./rig.ts";

export const CLI = join(import.meta.dir, "..", "..", "cli.ts");
export const BUN = Bun.which("bun") ?? "bun";

/** Runs `argv` in the rig's environment with `input` on stdin: its exit code and stdout. */
export const run = async (rig: Rig, argv: readonly string[], input = "") => {
  const child = Bun.spawn([...argv], {
    env: testEnv(rig),
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, exit_code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { stdout, exit_code, lines: stdout.trim().split("\n") };
};
