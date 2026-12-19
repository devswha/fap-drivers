import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect } from "../sdk.ts";
import { signalGroup, type Processes } from "../src/core/process/group-ending.ts";
import { streamFrom } from "../src/device/reach.ts";
import { testEnv } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A device thread's event stream over ssh (device/subscription.ts): a reach this machine started,
// which leads its own process group, stopped when the subscription ends.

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

test("a stream whose reach has exited stops without an error where the system refuses to signal the exited group", async () => {
  // The reach says which group it leads first, so a stop that never signals it cannot leave it.
  const PATH = makeReach(rig, "ssh").program("ssh", 'echo "$$"; exec sleep 600');
  const { settings } = connect({ env: { ...testEnv(rig), PATH, FAP_DRIVERS_TRANSPORT: "ssh" } });
  let refused = false;
  const exitedThenRefused: Processes = {
    kill: (target) => {
      signalGroup(-target, "SIGKILL");
      refused = true;
      throw refusedAsOnMacos();
    },
    leaderExited: () => Promise.resolve(refused),
  };
  const stream = streamFrom(settings, "box", "stream events", exitedThenRefused);
  const { value: leader } = await stream.lines[Symbol.asyncIterator]().next();

  let stopped: string;
  try {
    stopped = await stream.stop().then(
      () => "stopped",
      (error: unknown) => `rejected: ${String(error)}`,
    );
  } finally {
    if (!refused) signalGroup(Number(leader), "SIGKILL");
  }

  expect({ stopped, refused }).toEqual({ stopped: "stopped", refused: true });
});

test("a stream whose reach has exited is waited for at its stop, never signalled (code-yeongyu/fap-drivers#17)", async () => {
  // The reach ends by itself a moment after it starts; the system reads its leader as exited, as
  // in the window before Bun reaps it, so any signal at all fails the stop.
  const PATH = makeReach(rig, "ssh").program("ssh", 'echo "$$"; exec sleep 0.3');
  const { settings } = connect({ env: { ...testEnv(rig), PATH, FAP_DRIVERS_TRANSPORT: "ssh" } });
  const signals: number[] = [];
  const exiting: Processes = {
    kill: (target) => {
      signals.push(target);
      throw new Error("signalled a leader that had exited");
    },
    leaderExited: () => Promise.resolve(true),
  };
  const stream = streamFrom(settings, "box", "stream events", exiting);
  await stream.lines[Symbol.asyncIterator]().next();

  const stopped = await stream.stop().then(
    () => "stopped",
    (error: unknown) => `rejected: ${String(error)}`,
  );

  expect({ stopped, signals }).toEqual({ stopped: "stopped", signals: [] });
});
