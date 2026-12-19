import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { connect } from "../sdk.ts";
import { gone, until } from "../src/conformance/bench.ts";
import { waitForFile } from "../src/core/files.ts";
import { readLock } from "../src/core/lock.ts";
import { ok, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// Gate review 2 of the env piece: a terminal agent behind a bridge is refused by name; a turn
// published before a late refusal is reported, not hidden; a keyed retry of an unfinished turn
// gets a runner; an unreadable certificate path is refused by name.

let rig: Rig;
let reach: Reach | undefined;

beforeEach(() => {
  rig = makeRig();
});

afterEach(async () => {
  rig.release();
  if (reach !== undefined) await quietAll(reach.there);
  reach = undefined;
  rig.dispose();
});

const NAME = "HARNESS_TEST_COLOR";
const refusedFor = (reason: string, names: readonly string[]) => ({
  kind: "error",
  error: { code: "unsupported", details: { reason, names } },
});

test("a terminal agent behind a bridge is refused by name before anything is made", async () => {
  const through = makeReach(rig, "hc");
  reach = through;
  const specs = join(rig.base, "specs");
  mkdirSync(specs, { recursive: true });
  writeFileSync(
    join(specs, "term.json"),
    JSON.stringify({
      fap: 1,
      id: "term-echo",
      label: "A terminal agent",
      wire: "terminal",
      command: [join(import.meta.dir, "support", "fake-fap.ts")],
    }),
  );
  const client = through.client({ OMO_HARNESS_DRIVERS: specs, [NAME]: "synthetic-blue-value" });

  const made = await client.thread_create({ harness: "term-echo", prompt: "hello" });

  expect(made).toMatchObject(refusedFor("env_terminal", [NAME]));
  expect(ok(await client.thread_list({ all_scope: true })).threads).toEqual([]);
});

test("a first turn published before its certificate vanished is reported, and ends refused there", async () => {
  const through = makeReach(rig, "hc");
  reach = through;
  const cert = join(rig.base, "cert.pem");
  writeFileSync(cert, "synthetic certificate");
  const PATH = through.program("mkfifo", `rm -f '${cert}'\nexec /usr/bin/mkfifo "$@"`);
  const client = through.client({ PATH, SSL_CERT_FILE: cert });

  const made = await client
    .device("far-box")
    .thread_create({ harness: "echo", prompt: "env-hash SSL_CERT_FILE" });

  expect(made).toMatchObject({ kind: "ok" });
  const thread = made.kind === "ok" ? made.thread.thread : "";
  const read = ok(await through.there.thread_read({ thread, wait_ms: WAIT_MS }));
  expect(read.turn).toMatchObject({ turn_id: "t0001", status: "error" });
  expect(JSON.stringify(read.turn)).toContain("env_scrubbed");
});

test("a keyed retry of a turn whose runner died gets a runner and its result", async () => {
  rig.hold();
  const client = connect({ env: testEnv(rig), home: rig.base });
  const dir = await rig.thread({ mode: "print" });
  const thread = basename(dir);
  ok(await client.thread_send({ thread, message: "first" }));
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  const sent = ok(await client.thread_send({ thread, message: "second", idempotency_key: "k2" }));
  const runner = (await readLock(dir))?.pid;
  if (runner === undefined) throw new Error("the held turn has no runner");
  process.kill(runner, "SIGKILL");
  expect(await until(() => gone(runner), [], WAIT_MS)).toBe(true);
  rig.release();

  const again = ok(await client.thread_send({ thread, message: "second", idempotency_key: "k2" }));
  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));

  const turn = "turn_id" in sent ? sent.turn_id : "";
  expect(again).toMatchObject({ turn_id: turn });
  expect(read.turn).toMatchObject({ turn_id: turn, status: "success" });
  await quietAll(client);
}, 60_000);

for (const name of ["SSL_CERT_FILE", "SSL_CERT_DIR"]) {
  test(`an unreadable ${name} is refused by name, here and on a device`, async () => {
    const through = makeReach(rig, "hc");
    reach = through;
    const locked = join(rig.base, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    try {
      const client = through.client({ [name]: join(locked, "inside") });

      const here = await client.thread_create({ harness: "echo", prompt: "x" });
      const far = await client.device("far-box").thread_create({ harness: "echo", prompt: "x" });

      expect(here).toMatchObject(refusedFor("env_scrubbed", [name]));
      expect(far).toMatchObject(refusedFor("env_scrubbed", [name]));
    } finally {
      chmodSync(locked, 0o700);
    }
  });
}
