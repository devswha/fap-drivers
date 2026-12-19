import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect } from "../sdk.ts";
import { signalGroup, type Processes } from "../src/core/process/group-ending.ts";
import { processPipe } from "../src/link/providers.ts";
import { testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The pipe a provider holds to another machine: a process this machine started, which leads its
// own process group.

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

// What process.kill throws on macOS for a group whose members have all exited and are not reaped
// yet; Linux delivers the same signal and throws nothing.
const refusedAsOnMacos = (): Error =>
  Object.assign(new Error("kill() failed: EPERM: Operation not permitted"), {
    code: "EPERM",
    syscall: "kill",
  });

test("a pipe whose far end has exited closes without an error where the system refuses to signal the exited group", async () => {
  const { settings } = connect({ env: testEnv(rig), home: rig.base });
  let refused = false;
  // The far end runs until the pipe signals its group; it is gone at that moment, and the system
  // answers as macOS does for a group of exited processes.
  const exitedThenRefused: Processes = {
    kill: (target) => {
      signalGroup(-target, "SIGKILL");
      refused = true;
      throw refusedAsOnMacos();
    },
    leaderExited: () => Promise.resolve(refused),
  };
  // It says which group it leads first, so a close that never signals it cannot leave it behind.
  const pipe = processPipe(settings, ["sh", "-c", "echo $$; exec sleep 600"], exitedThenRefused);
  const { value: leader } = await pipe.lines[Symbol.asyncIterator]().next();

  let closed: string;
  try {
    closed = await pipe.close().then(
      () => "closed",
      (error: unknown) => `rejected: ${String(error)}`,
    );
  } finally {
    if (!refused) signalGroup(Number(leader), "SIGKILL");
  }

  expect({ closed, refused }).toEqual({ closed: "closed", refused: true });
});

test("a pipe whose far end has exited is waited for at its close, never signalled (code-yeongyu/fap-drivers#17)", async () => {
  const { settings } = connect({ env: testEnv(rig), home: rig.base });
  const signals: number[] = [];
  // The far end ends by itself a moment after it starts; the system reads its leader as exited,
  // as in the window before Bun reaps it, so any signal at all fails the close.
  const exiting: Processes = {
    kill: (target) => {
      signals.push(target);
      throw new Error("signalled a leader that had exited");
    },
    leaderExited: () => Promise.resolve(true),
  };
  const pipe = processPipe(settings, ["sh", "-c", "echo $$; exec sleep 0.3"], exiting);
  await pipe.lines[Symbol.asyncIterator]().next();

  const closed = await pipe.close().then(
    () => "closed",
    (error: unknown) => `rejected: ${String(error)}`,
  );

  expect({ closed, signals }).toEqual({ closed: "closed", signals: [] });
});
