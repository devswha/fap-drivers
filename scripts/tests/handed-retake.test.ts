import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { envCheck } from "../src/core/env-check.ts";
import type { TurnId } from "../src/core/ids.ts";
import * as lock from "../src/core/lock.ts";
import { runThread } from "../src/core/runner.ts";
import { openTurn, readResult } from "../src/core/turns.ts";
import { testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { NAME } from "./support/two-turns.ts";

// A send handing values that lands after its runner's last look at the queue, but before that
// runner lets go of the thread, is the runner's to serve: it retakes the thread. A runner started
// in between by a client that hands nothing must not fail that send's turn by name; it leaves the
// turn to the runner that has the values, and that runner serves it once the thread is let go.
// The interleaving is forced: the send is published inside the first runner's release, and the
// plain runner is seated before that release returns.

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

const VALUE = "synthetic-retake-value-1f";

test("a handed send accepted just before its runner's release is served with its values, not failed by a plain runner", async () => {
  const home = await rig.thread({ mode: "print" });
  const handed = { [NAME]: VALUE };
  const originalRelease = lock.releaseLock;
  const originalAdmit = lock.admitRunner;
  const plainSeated = Promise.withResolvers<void>();
  let plain: Promise<void> | undefined;
  let sent: TurnId | undefined;
  const release = spyOn(lock, "releaseLock");
  const admit = spyOn(lock, "admitRunner");
  try {
    admit.mockImplementation(async (threadDir, generation, held) => {
      const admitted = await originalAdmit(threadDir, generation, held);
      if (generation === 2) plainSeated.resolve();
      return admitted;
    });
    release.mockImplementation(async (threadDir, generation, held) => {
      if (sent !== undefined || generation !== 1) {
        await originalRelease(threadDir, generation, held);
        return;
      }
      const turn = await openTurn(home, { message: "hello", model: "m1", env: envCheck(handed) });
      sent = turn.turn_id;
      await originalRelease(threadDir, generation, held);
      plain = runThread(home, { env: testEnv(rig) });
      await plainSeated.promise;
    });

    await runThread(home, { env: { ...testEnv(rig), ...handed }, handed });
    await plain;

    if (sent === undefined) throw new Error("the send was never published");
    expect(await readResult(home, sent)).toMatchObject({
      status: "success",
      response: "echo: hello",
    });
  } finally {
    release.mockRestore();
    admit.mockRestore();
    await plain;
  }
}, 60_000);
