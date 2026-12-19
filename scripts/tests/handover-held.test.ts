import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { connect } from "../sdk.ts";
import { checkOf } from "../src/core/env-secrets/env-check.ts";
import { now, waitForFile } from "../src/core/disk/files.ts";
import {
  admitRunner,
  processStart,
  releaseLock,
  takeGeneration,
  type RunnerLock,
} from "../src/core/process/lock.ts";
import { watchPaths } from "../src/core/disk/tail.ts";
import { readResult } from "../src/core/thread-store/turns.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { ok, quiet, testEnv, WAIT_MS } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A runner that finished its queue lets its generation go and, finding work, takes the next one:
// its lock names it before its seat does. A send that lands in between is the runner's to serve.
// A caller that hands nothing is answered at once and its turn stays queued; one that hands
// values is answered once that runner's seat shows it took them, never refused for the gap.

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

const NAME = "HARNESS_TEST_COLOR";
const VALUE = "synthetic-handed-value-7f3a";

// Generation 1 released; generation 2 held by this live process, its seat not written yet.
const retaking = async (dir: string, env?: RunnerLock["env"]): Promise<RunnerLock> => {
  const first: RunnerLock = { at: now(), pid: process.pid };
  await takeGeneration(dir, 1, first);
  await releaseLock(dir, 1, first);
  const started_at = await processStart(process.pid);
  const second: RunnerLock = {
    at: now(),
    pid: process.pid,
    ...(started_at === undefined ? {} : { started_at }),
    ...(env === undefined ? {} : { env }),
  };
  await takeGeneration(dir, 2, second);
  return second;
};

test("a send that lands while the runner retakes the thread is queued for it, not refused", async () => {
  const dir = await rig.thread({ mode: "print" });
  await retaking(dir);
  const client = connect({ env: testEnv(rig), home: rig.base });

  const sent = ok(await client.thread_send({ thread: basename(dir), message: "in the gap" }));

  const turn = "turn_id" in sent ? sent.turn_id : "none";
  expect(existsSync(join(dir, "turns", turn, "request.json"))).toBe(true);
});

// Resolves once the send has posted its turn; turns/ is made by the send itself, so the watch is
// armed again until the slot is there.
const posted = async (dir: string): Promise<boolean> => {
  const slot = join(dir, "turns", "t0001");
  const deadline = Date.now() + WAIT_MS;
  while (!existsSync(slot) && Date.now() < deadline) {
    const changes = watchPaths([dir, join(dir, "turns")]);
    if (!existsSync(slot)) await changes.next();
    changes.close();
  }
  return waitForFile(join(slot, "request.json"), WAIT_MS);
};

const handedClient = () => connect({ env: { ...testEnv(rig), [NAME]: VALUE }, home: rig.base });

test("a handed send that lands while the runner retakes the thread is answered once its seat shows the values taken", async () => {
  const dir = await rig.thread({ mode: "print" });
  const lock = await retaking(dir, checkOf({ [NAME]: VALUE }));
  const client = handedClient();

  const sending = client.thread_send({ thread: basename(dir), message: "in the gap" });
  expect(await posted(dir)).toBe(true);
  expect(await admitRunner(dir, 2, lock)).toBe(true);
  const sent = ok(await sending);

  expect(sent).toMatchObject({ turn_id: "t0001" });
  expect(existsSync(join(dir, "turns", "t0001", "request.json"))).toBe(true);
}, 60_000);

test("a handed send whose holder lets the thread go while it waits starts a runner of its own", async () => {
  const dir = await rig.thread({ mode: "print" });
  const lock = await retaking(dir, checkOf({ [NAME]: VALUE }));
  const client = handedClient();

  const sending = client.thread_send({ thread: basename(dir), message: "in the gap" });
  expect(await posted(dir)).toBe(true);
  await releaseLock(dir, 2, lock);
  const sent = ok(await sending);
  await quiet(client, basename(dir));

  expect(sent).toMatchObject({ turn_id: "t0001" });
  expect((await readResult(dir, TurnId("t0001")))?.status).toBe("success");
}, 60_000);

test("a handed send that meets a seated holder with other values is refused by name, its turn withdrawn", async () => {
  const dir = await rig.thread({ mode: "print" });
  const lock = await retaking(dir, checkOf({ [NAME]: VALUE }));
  const client = handedClient();

  const sending = client.thread_send({ thread: basename(dir), message: "in the gap" });
  expect(await posted(dir)).toBe(true);
  const other = checkOf({ [NAME]: "other-setting-value" });
  if (other === undefined) throw new Error("a handed value makes a check");
  expect(await admitRunner(dir, 2, { ...lock, env: other })).toBe(true);
  const refused = await sending;

  expect(refused).toMatchObject({
    kind: "error",
    error: { details: { reason: "env_not_applied", names: [NAME] } },
  });
  expect(existsSync(join(dir, "turns", "t0001", "request.json"))).toBe(false);
}, 60_000);
