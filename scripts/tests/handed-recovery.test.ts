import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { isSameProcess, readLock } from "../src/core/process/lock.ts";
import { ok, quietAll, quietAllWith, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { endProcess } from "./support/rig-runners.ts";

// What a keyed call was answered for stays the work a retry of that key finishes on the machine
// that keeps the key (a caller answers its own replay from the receipt it kept): a runner
// restart that fails keeps the turn, a steer promoted to a turn is run once its runner died, and
// a create repaired under its key answers with the turn it published.

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  rig.set("FAKE_HC_CLEAN_ENV", "1");
  reach = makeReach(rig, "hc");
});

afterEach(async () => {
  try {
    rig.release();
    await quietAllWith(reach.there, AbortSignal.timeout(WAIT_MS));
  } finally {
    try {
      rig.dispose();
    } finally {
      rig.restoreEnv();
    }
  }
});

const NAME = "HARNESS_TEST_COLOR";
const holdSwitches = (modes = "hold") => ({
  [KIT_ENV.mode]: modes,
  [KIT_ENV.hold]: rig.held.slice(0, -".held".length),
});
const stateDir = () => join(reach.far, ".local", "state", "fap-drivers");
const threadDir = (thread: string) => join(stateDir(), "threads", thread);
const resultOf = (thread: string, turn: string): unknown => {
  const path = join(threadDir(thread), "turns", turn, "result.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
};

const killRunner = async (thread: string): Promise<void> => {
  const lock = await readLock(threadDir(thread));
  if (lock?.pid === undefined || !(await isSameProcess(lock.pid, lock.started_at))) {
    throw new Error("the runner of this test's thread is not identified");
  }
  expect(endProcess(lock.pid)).toBe(true);
};

test("a runner restart that fails keeps the turn a keyed send was answered for, and the next retry runs it", async () => {
  const once = join(rig.base, "fail-next-pipe");
  const PATH = reach.program(
    "mkfifo",
    `if [ -e '${once}' ]; then rm -f '${once}'; exit 1; fi\nexec /usr/bin/mkfifo "$@"`,
  );
  const far = reach
    .client({ ...holdSwitches(), PATH, [NAME]: "synthetic-blue-value" })
    .device("far-box");
  const { thread } = ok(await far.thread_create({ harness: "echo", prompt: "first" })).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  const keyed = { thread, message: "second", idempotency_key: "k2" };
  const sent = ok(await far.thread_send(keyed));
  await killRunner(thread);
  rig.release();

  // The caller answers its own keyed replay from the receipt it kept (device/addressed.ts); the key
  // owes its turn on the machine that holds the thread, so the retry is made there.
  const owner = reach.owner({ PATH, FAP_DRIVERS_VIA: "hc", [NAME]: "synthetic-blue-value" });
  const there = { ...keyed, all_scope: true };
  writeFileSync(once, "");
  const failed = await owner.thread_send(there);
  const kept = existsSync(join(threadDir(thread), "turns", "t0002", "request.json"));
  const again = ok(await owner.thread_send(there));
  await quietAll(reach.there);

  expect(sent).toMatchObject({ turn_id: "t0002" });
  expect(failed).toMatchObject({ kind: "error" });
  expect(kept).toBe(true);
  expect(again).toMatchObject({ turn_id: "t0002" });
  expect(resultOf(thread, "t0002")).toMatchObject({ status: "success" });
}, 60_000);

test("a keyed steer promoted to a turn is run when its key is sent again after its runner died", async () => {
  const rpc = join(rig.base, "drivers", "echo-rpc.ts");
  const echo = JSON.stringify(join(import.meta.dir, "support", "echo-driver.ts"));
  writeFileSync(rpc, `export { driverRpc as driver } from ${echo};\n`);
  const far = reach
    .client({ ...holdSwitches("hold,ignore_steer"), [NAME]: "synthetic-blue-value" })
    .device("far-box");
  const { thread } = ok(await far.thread_create({ harness: "echo-rpc", prompt: "first" })).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  const steer = { thread, message: "steered", delivery: "steer", idempotency_key: "s2" } as const;
  const promoted = ok(await far.thread_send(steer));
  await killRunner(thread);
  rig.release();

  const owner = reach.owner({ [NAME]: "synthetic-blue-value" });
  const again = ok(await owner.thread_send({ ...steer, all_scope: true }));
  await quietAll(reach.there);

  expect(promoted).toMatchObject({ delivery: "follow_up", turn_id: "t0002" });
  expect(again).toMatchObject({ delivery: "follow_up", turn_id: "t0002" });
  expect(resultOf(thread, "t0002")).toMatchObject({ status: "success" });
}, 60_000);

test("a create repaired under its key answers with the turn it published, even one refused later", async () => {
  const cert = join(rig.base, "synthetic.pem");
  writeFileSync(cert, "synthetic certificate");
  const args = { harness: "echo", prompt: "env-hash SSL_CERT_FILE", idempotency_key: "c1" };
  const first = ok(await reach.owner({ SSL_CERT_FILE: cert }).thread_create(args));
  const { thread } = first.thread;
  await quietAll(reach.there);
  // As a creating process that died after storing its thread, before its first turn and its key.
  rmSync(join(stateDir(), "idempotency"), { recursive: true, force: true });
  rmSync(join(threadDir(thread), "turns", "t0001"), { recursive: true, force: true });
  // The certificate is usable when the create checks it and is removed the moment the runner has
  // read its handed values: a fault at that read, not a race with anything the launcher runs.
  const FAKE_HC_BG_PRELOAD = join(import.meta.dir, "support", "unusable-at-read.ts");
  // The fake reach's switch is this process's too, so the client never hands it over.
  rig.set("FAKE_HC_BG_PRELOAD", FAKE_HC_BG_PRELOAD);

  const repaired = await reach
    .owner({ FAP_DRIVERS_VIA: "hc", SSL_CERT_FILE: cert, FAKE_HC_BG_PRELOAD })
    .thread_create(args);
  await quietAll(reach.there);

  expect(repaired).toMatchObject({ kind: "ok", prompt: { turn_id: "t0001" } });
  expect(resultOf(thread, "t0001")).toMatchObject({
    status: "error",
    error: expect.stringMatching(/env_scrubbed/),
  });
}, 60_000);
