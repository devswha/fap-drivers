import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { endGroup, signalGroup, systemProcesses, type Processes } from "../src/core/child.ts";
import { kit } from "../src/driver/kit.ts";
import { versionOf } from "../src/device/harness-surfaces.ts";
import { testEnv } from "./support/client.ts";
import { driver as echoDriver } from "./support/echo-driver.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A group whose leader has exited holds only exiting processes until the leader is reaped, and
// macOS refuses to signal it (EPERM) where Linux takes the signal. That refusal is forgiven only
// once the leader has exited; a group whose leader runs and refuses is a real error (#223).

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

const refusedAsOnMacos = (): Error =>
  Object.assign(new Error("kill() failed: EPERM: Operation not permitted"), {
    code: "EPERM",
    syscall: "kill",
  });

// Every signal is refused as macOS refuses one to a group of exited processes; whether the leader
// has exited is the system's own answer.
const refusingEvery: Processes = {
  kill: () => {
    throw refusedAsOnMacos();
  },
  leaderExited: systemProcesses.leaderExited,
};

test("a version probe whose exited group refuses the signal still answers its version", async () => {
  const binary = join(rig.base, "probe");
  writeFileSync(binary, "#!/bin/sh\necho 'probe 1.2.3'\n");
  chmodSync(binary, 0o755);
  const { settings } = connect({ env: testEnv(rig), home: rig.base });

  const version = await versionOf(settings, echoDriver(kit), binary, refusingEvery);

  expect(version).toBe("probe 1.2.3");
});

test("a group whose leader still runs and refuses the signal is an error", async () => {
  const child = Bun.spawn(["sleep", "600"], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  try {
    const ended = await endGroup(child.pid, "SIGTERM", refusingEvery).then(
      () => "ended",
      (error: unknown) => String(error),
    );

    expect(ended).toContain("EPERM");
  } finally {
    signalGroup(child.pid, "SIGKILL");
    await child.exited;
  }
});
