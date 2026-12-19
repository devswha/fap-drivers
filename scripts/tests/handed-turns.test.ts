import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { isSameProcess, readLock } from "../src/core/process/lock.ts";
import { ok, quietAll, quietAllWith, WAIT_MS } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { endProcess } from "./support/rig-runners.ts";

// Every turn of a device thread runs with the values its own sender handed over in
// connect({ env }), as its child gets them, or ends refused by name: a steer that became a turn,
// a turn whose certificate went away before its child started, a create replayed under its key.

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
const hash = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex");
const far = (extra: Record<string, string> = {}) => reach.client(extra).device("far-box");
const holdSwitches = () => ({
  [KIT_ENV.mode]: "hold",
  [KIT_ENV.hold]: rig.held.slice(0, -".held".length),
});
const farThread = async () => {
  const row = ok(await reach.there.here.thread_list({ all_scope: true })).threads[0];
  if (row === undefined) throw new Error("the far side holds no thread");
  return join(reach.far, ".local", "state", "fap-drivers", "threads", row.thread);
};

test("a steer promoted to a turn keeps its sender's values when another sender's runner takes it", async () => {
  const rpc = join(rig.base, "drivers", "echo-rpc.ts");
  const echo = JSON.stringify(join(import.meta.dir, "support", "echo-driver.ts"));
  writeFileSync(rpc, `export { driverRpc as driver } from ${echo};\n`);
  const blue = far({
    ...holdSwitches(),
    [KIT_ENV.mode]: "hold,ignore_steer",
    [NAME]: "synthetic-blue-value",
  });
  const created = ok(await blue.thread_create({ harness: "echo-rpc", prompt: "first" }));
  const { thread } = created.thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const steer = ok(
    await blue.thread_send({ thread, message: `env-hash ${NAME}`, delivery: "steer" }),
  );
  const dir = await farThread();
  const lock = await readLock(dir);
  if (lock?.pid === undefined || !(await isSameProcess(lock.pid, lock.started_at))) {
    throw new Error("the runner of this test's thread is not identified");
  }
  expect(endProcess(lock.pid)).toBe(true);
  rig.release();
  ok(await far({ [NAME]: "synthetic-green-value" }).thread_send({ thread, message: "restart" }));
  await quietAll(reach.there);

  const promoted: unknown = JSON.parse(
    readFileSync(join(dir, "turns", "t0002", "result.json"), "utf8"),
  );
  expect(steer).toMatchObject({ delivery: "follow_up", turn_id: "t0002" });
  expect(promoted).toMatchObject({
    status: "error",
    error: expect.stringMatching(/^env_changed_while_running: /),
  });
}, 60_000);

test("a queued turn whose certificate is gone when its child starts ends refused, never run without it", async () => {
  const cert = join(rig.base, "synthetic.pem");
  writeFileSync(cert, "synthetic certificate");
  const sender = far({ ...holdSwitches(), SSL_CERT_FILE: cert });
  const created = ok(await sender.thread_create({ harness: "echo", prompt: "first" }));
  const { thread } = created.thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const sent = ok(await sender.thread_send({ thread, message: "env-hash SSL_CERT_FILE" }));
  unlinkSync(cert);
  rig.release();
  const read = ok(await sender.thread_read({ thread, wait_ms: WAIT_MS }));

  expect(sent).toMatchObject({ delivery: "follow_up", turn_id: "t0002" });
  expect(read.turn).toMatchObject({
    turn_id: "t0002",
    status: "error",
    error: expect.stringMatching(/^env_scrubbed: /),
  });
}, 60_000);

test("a create replayed under its key with another value while its runner works is refused", async () => {
  const args = { harness: "echo", prompt: `env-hash ${NAME}`, idempotency_key: "keyed-create" };
  const blue = far({ ...holdSwitches(), [NAME]: "synthetic-blue-value" });
  const created = ok(await blue.thread_create(args));
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const replayed = await far({ ...holdSwitches(), [NAME]: "synthetic-green-value" }).thread_create(
    args,
  );
  rig.release();
  const read = ok(await blue.thread_read({ thread: created.thread.thread, wait_ms: WAIT_MS }));

  expect(replayed).toMatchObject({
    kind: "error",
    error: {
      code: "unsupported",
      details: { reason: "env_changed_while_running", names: [NAME] },
    },
  });
  expect(read.turn).toMatchObject({
    status: "success",
    response: `echo: ${hash("synthetic-blue-value")}`,
  });
});
