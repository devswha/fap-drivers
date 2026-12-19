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
import { waitForFile } from "../src/core/disk/files.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { redactInto } from "../src/core/process/masked-tail.ts";
import { HIDDEN, textRedactor } from "../src/core/redaction/redact.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { ok, quiet, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A handed value quoted in a child's normal output is stored nowhere: not in its frames, its
// result, its events or what a read answers, on the turn of the client that handed it and on a
// later one from a client that did not. A value split across writes is still hidden. A call is
// accepted only on the runner's acknowledgement, never on its exit code.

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

const stored = (dir: string): string => {
  const turns = join(dir, "turns");
  const files = readdirSync(turns).flatMap((slot) =>
    ["raw.ndjson", "result.json", "stderr.log"].map((file) => join(turns, slot, file)),
  );
  return [...files, join(dir, "events.ndjson")]
    .filter(existsSync)
    .map((path) => readFileSync(path, "utf8"))
    .join("");
};

test("a handed value a child quotes in its output is stored and answered masked, on every turn of its runner", async () => {
  rig.hold();
  const handed = connect({ env: { ...testEnv(rig), [NAME]: VALUE }, home: rig.base });
  const plain = connect({ env: testEnv(rig), home: rig.base });
  const { thread } = ok(
    await handed.thread_create({ harness: "echo", prompt: `say-env ${NAME}` }),
  ).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  ok(await plain.thread_send({ thread, message: `say-env ${NAME}` }));
  rig.release();
  await quiet(plain, thread);

  const read = JSON.stringify(ok(await plain.thread_read({ thread })));
  const kept = stored(threadPath(plain.settings.stateDir, ThreadId(thread)));
  expect(kept).toContain(`settings: ${HIDDEN}`);
  expect(kept).not.toContain(VALUE);
  expect(read).not.toContain(VALUE);
}, 60_000);

test("a value with a newline written across two pieces is hidden whole", async () => {
  const value = "synthetic-first-line\nsynthetic-second-line";
  const path = join(rig.base, "split.log");
  const pieces = ["before synthetic-first-line\n", "synthetic-second-line after\n"];
  async function* written(): AsyncGenerator<Uint8Array> {
    for (const piece of pieces) yield new TextEncoder().encode(piece);
  }

  await redactInto(written(), path, textRedactor([value]));

  const logged = readFileSync(path, "utf8");
  expect(logged).not.toContain(value);
  expect(logged).not.toContain("synthetic-first-line");
  expect(logged).toBe(`before ${HIDDEN} after\n`);
});

for (const code of [0, 78]) {
  test(`a create whose runner exits ${code} without taking its env is refused by name, its turn withdrawn`, async () => {
    const bin = join(rig.base, `exit-${code}-bun`);
    mkdirSync(bin);
    const real = Bun.which("bun") ?? process.execPath;
    writeFileSync(
      join(bin, "bun"),
      `#!/bin/sh\ncase "$*" in *runner.ts*) exit ${code};; esac\nexec '${real}' "$@"\n`,
    );
    chmodSync(join(bin, "bun"), 0o755);
    const caller = join(rig.base, `caller-${code}.ts`);
    writeFileSync(
      caller,
      [
        `import { connect } from ${JSON.stringify(join(import.meta.dir, "..", "sdk.ts"))};`,
        `const client = connect({ env: { ...process.env, ${NAME}: ${JSON.stringify(VALUE)} }, home: ${JSON.stringify(rig.base)} });`,
        `console.log(JSON.stringify(await client.thread_create({ harness: "echo", prompt: "never" })));`,
      ].join("\n"),
    );
    const env = { ...testEnv(rig), PATH: `${bin}:${process.env["PATH"] ?? ""}` };
    const child = Bun.spawn([real, caller], { env, stdout: "pipe", stderr: "inherit" });
    const made: unknown = JSON.parse(await new Response(child.stdout).text());
    await child.exited;
    const client = connect({ env: testEnv(rig), home: rig.base });
    const listed = ok(await client.thread_list({ all_scope: true })).threads;

    expect(made).toMatchObject({
      kind: "error",
      error: { details: { reason: "env_not_applied", names: [NAME] } },
    });
    for (const row of listed) {
      const dir = threadPath(client.settings.stateDir, ThreadId(row.thread));
      expect(existsSync(join(dir, "turns", "t0001", "request.json"))).toBe(false);
    }
  });
}
