import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { resolveSettings } from "../../src/core/env-secrets/env.ts";
import type { FleetNode } from "../../src/core/fleet/fleet.ts";
import type { Origin } from "../../src/core/thread-store/origin.ts";
import { testEnv } from "./client.ts";
import type { Rig } from "./rig.ts";

export const MACHINE = "build-box";
export const NOW = Date.parse("2026-11-24T01:00:00.000Z");
export const now = () => NOW;

export const fleetSettings = (rig: Rig) =>
  resolveSettings({ env: { ...testEnv(rig), FAP_DRIVERS_MACHINE: MACHINE } });

export const node = (thread: string) => `${MACHINE}/${thread}`;

export const originBy = (parent: string | undefined, root: string): Origin => ({
  by:
    parent === undefined
      ? { kind: "process", id: `process:1@${MACHINE}`, machine: MACHINE }
      : { kind: "harness_thread", id: parent, machine: MACHINE },
  ...(parent === undefined ? {} : { parent }),
  root,
  ancestors: parent === undefined ? [] : [parent],
  truncated: false,
  via: "local",
  recorded_at: "2026-11-24T00:00:00.000Z",
});

// A thread record in the rig's state folder, with `patch` laid over what the rig writes.
export const threadIn = async (
  rig: Rig,
  patch: (id: string) => Record<string, unknown> = () => ({}),
) => {
  const dir = await rig.thread({ mode: "print" });
  const id = basename(dir);
  const file = join(dir, "thread.json");
  const record: unknown = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...Object(record), ...patch(id) }));
  return { dir, id };
};

export const only = (nodes: readonly FleetNode[]): FleetNode => {
  const [first, ...rest] = nodes;
  if (first === undefined || rest.length > 0) throw new Error(`${nodes.length} nodes`);
  return first;
};
