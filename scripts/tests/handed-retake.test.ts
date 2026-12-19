import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { envCheck } from "../src/core/env-secrets/env-check.ts";
import type { TurnId } from "../src/core/primitives/ids.ts";
import * as lock from "../src/core/process/lock.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { openTurn, readResult } from "../src/core/thread-store/turns.ts";
import * as waiters from "../src/core/turn-runner/waiters.ts";
import { testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { NAME } from "./support/two-turns.ts";

// A send handing values that lands after its runner's last look at the queue, but before that
// runner lets go of the thread, is the runner's to serve: it retakes the thread. A runner started
// in between by a client that hands nothing must not fail that send's turn by name; it leaves the
// turn to the runner that has the values, and that runner serves it once the thread is let go.
// The interleaving is forced through hooks, never left to scheduling or a watch: the send is
// published inside the first runner's release, the plain runner is seated before that release
// returns, and the first runner's wait for the thread to be let go ends once the plain runner has
// released its generation.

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
  const originalLetGo = waiters.letGo;
  const plainSeated = Promise.withResolvers<void>();
  const plainReleased = Promise.withResolvers<void>();
  let waitedForLetGo = 0;
  let plain: Promise<void> | undefined;
  let sent: TurnId | undefined;
  const release = spyOn(lock, "releaseLock");
  const admit = spyOn(lock, "admitRunner");
  const letGo = spyOn(waiters, "letGo");
  // A plain runner that settles, whatever it did, is a reason for every hook to stop waiting.
  const unlessPlainEnds = (waiting: Promise<void>, what: string) =>
    Promise.race([
      waiting,
      (plain ?? Promise.resolve()).then(() => {
        throw new Error(`the plain runner ended before ${what}`);
      }),
    ]);
  try {
    letGo.mockImplementation(async (threadDir) => {
      waitedForLetGo += 1;
      await unlessPlainEnds(plainReleased.promise, "it released generation 2");
      await originalLetGo(threadDir);
    });
    admit.mockImplementation(async (threadDir, generation, held) => {
      const admitted = await originalAdmit(threadDir, generation, held);
      if (generation === 2) plainSeated.resolve();
      return admitted;
    });
    release.mockImplementation(async (threadDir, generation, held) => {
      if (sent !== undefined || generation !== 1) {
        await originalRelease(threadDir, generation, held);
        if (generation === 2) plainReleased.resolve();
        return;
      }
      const turn = await openTurn(home, { message: "hello", model: "m1", env: envCheck(handed) });
      sent = turn.turn_id;
      await originalRelease(threadDir, generation, held);
      plain = runThread(home, { env: testEnv(rig) });
      // A plain runner that failed or ended unseated fails this test with its own reason instead
      // of holding this release until the budget.
      await unlessPlainEnds(plainSeated.promise, "it was seated in generation 2");
    });

    await runThread(home, { env: { ...testEnv(rig), ...handed }, handed });
    await plain;

    if (sent === undefined) throw new Error("the send was never published");
    // The retake went through the hooked wait: the plain runner held the thread when it was asked.
    expect(waitedForLetGo).toBe(1);
    expect(await readResult(home, sent)).toMatchObject({
      status: "success",
      response: "echo: hello",
    });
  } finally {
    release.mockRestore();
    admit.mockRestore();
    letGo.mockRestore();
    await plain;
  }
}, 60_000);
