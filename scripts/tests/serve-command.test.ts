import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// `cli.ts serve` refuses what it cannot listen with: each case here is one it ends before it
// listens, with exit code 2 and the code of the refusal first on stderr.

const CLI = join(import.meta.dir, "..", "cli.ts");

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

const serveWith = async (...words: string[]) => {
  const child = Bun.spawn([process.execPath, CLI, "serve", ...words], {
    env: testEnv(rig),
    stdout: "pipe",
    stderr: "pipe",
  });
  // A serve that listens prints where and runs until stopped: it is stopped at once, and the
  // case fails on what it printed.
  let printed = "";
  for await (const chunk of child.stdout) {
    printed = new TextDecoder().decode(chunk);
    child.kill();
    break;
  }
  const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
  return { code, printed, said: stderr.split(":")[0] };
};

test.each(["abc", "70000", "1.5"])(
  "serve --port %s is refused as invalid_arguments, exit 2, before it listens",
  async (value) => {
    const served = await serveWith("--port", value);

    expect(served).toEqual({ code: 2, printed: "", said: "invalid_arguments" });
  },
);

test("serve --port with no number after it is refused, never served on the default port", async () => {
  const served = await serveWith("--port");

  expect(served).toEqual({ code: 2, printed: "", said: "invalid_arguments" });
});

test("serve on a port another server holds exits 2 with the system's code", async () => {
  const holder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  try {
    const served = await serveWith("--port", String(holder.port));

    expect(served).toEqual({ code: 2, printed: "", said: "EADDRINUSE" });
  } finally {
    await holder.stop(true);
  }
});
