import { afterEach, beforeEach } from "bun:test";
import { join } from "node:path";
import { driverFolder } from "../../conformance.ts";
import { connect, type Harness } from "../../sdk.ts";
import { testEnv } from "./client.ts";
import { makeRig, type Rig } from "./rig.ts";
export const ECHO_T = join(import.meta.dir, "echo-surfaces.ts");
export const surfaceRig = () => {
  let rig: Rig;

  beforeEach(() => {
    rig = makeRig();
  });

  afterEach(() => {
    rig.dispose();
  });

  const envWith = (extra: Record<string, string> = {}): Record<string, string> => ({
    ...testEnv(rig),
    OMO_HARNESS_DRIVERS: driverFolder(ECHO_T, "driver", join(rig.base, "t-drivers")),
    ...extra,
  });

  const client = (extra: Record<string, string> = {}): Harness =>
    connect({ env: envWith(extra), home: rig.base });

  return { rig: () => rig, envWith, client };
};
export const errorOf = (result: { kind: string; error?: unknown }) =>
  result.kind === "error" ? result.error : undefined;
