import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { resolveSettings } from "../src/core/env-secrets/env.ts";
import { localNodes, type FleetNode } from "../src/core/fleet/fleet.ts";
import { renderFleet } from "../src/faces/cli/fleet-render.ts";
import { assemble } from "../src/core/fleet/fleet-tree.ts";
import { loadPointers, savePointer } from "../src/device/pointers.ts";
import { listKnown } from "../src/device/threads.ts";
import { testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A thread the caller's thread tools created, read by a client that has no thread tools.

const MACHINE = "build-box";
const NOW = Date.parse("2026-11-24T01:00:00.000Z");
const now = () => NOW;

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

const only = (nodes: readonly FleetNode[]): FleetNode => {
  const [first, ...rest] = nodes;
  if (first === undefined || rest.length > 0) throw new Error(`${nodes.length} nodes`);
  return first;
};

let relays = 0;

// A plain client (no thread tools) whose account relay answers `omo thread list` with `threads`,
// or fails when `threads` is undefined. Each call has a relay of its own.
const relayListing = (threads?: readonly Record<string, unknown>[]) => {
  relays += 1;
  const bin = join(rig.base, `relay-bin-${relays}`);
  mkdirSync(bin, { recursive: true });
  const answer = JSON.stringify({ kind: "ok", threads });
  const body =
    threads === undefined
      ? `echo "$*" >> '${join(bin, "calls")}'; echo 'relay down' >&2; exit 1`
      : `[ "$1 $2" = "thread list" ] || exit 2; echo '${answer}'`;
  writeFileSync(join(bin, "omo"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, "omo"), 0o755);
  const env = testEnv(rig);
  return resolveSettings({
    env: { ...env, FAP_DRIVERS_MACHINE: MACHINE, PATH: `${bin}:${env["PATH"] ?? ""}` },
  });
};

const toolsThread = () =>
  savePointer(join(rig.base, "state"), {
    id: Bun.randomUUIDv7(),
    kind: "omo-threads",
    device: "far-box",
    harness: "omo",
    name: "kept",
    idempotency_key: "k-relay",
    state: "open",
    last_seen: null,
    thread: "th-9",
  });

test("without thread tools a tools thread takes its status and model from the account relay", async () => {
  await toolsThread();
  const listed = { thread: "th-9", status: "live", state: "running" };
  const plain = relayListing([{ ...listed, model: { provider: "p", id: "m" } }]);

  const row = only(await localNodes(plain, { now }));

  expect(row).toMatchObject({ status: "running", freshness: "live", model: "p/m" });
});

test("a tools thread the relay lists inactive is inactive, and the tree says it is stopped", async () => {
  await toolsThread();
  const plain = relayListing([{ thread: "th-9", status: "resumable", state: "inactive" }]);

  const snapshot = assemble([], await localNodes(plain, { now }), now);

  expect(only(snapshot.nodes)).toMatchObject({ status: "inactive", freshness: "live" });
  expect(renderFleet(snapshot, { now: NOW })).toContain("  omo/?  inactive  stopped  ");
});

test("a tools thread the relay lists archived is archived", async () => {
  await toolsThread();
  const closed = relayListing([{ thread: "th-9", status: "archived", state: "archived" }]);

  const row = only(await localNodes(closed, { now, include_archived: true }));

  expect([row.status, row.freshness]).toEqual(["archived", "live"]);
});

const pointerStates = async () =>
  (await loadPointers(join(rig.base, "state"))).map((pointer) => pointer.state);

test("a tools thread the relay no longer lists is archived, and its pointer stays open", async () => {
  await toolsThread();
  const absent = relayListing([{ thread: "th-other", status: "live", state: "idle" }]);

  const row = only(await localNodes(absent, { now, include_archived: true }));

  expect([row.status, row.freshness]).toEqual(["archived", "live"]);
  expect(await pointerStates()).toEqual(["open"]);
});

test("thread_list without thread tools lists an addressable stale tools thread as open", async () => {
  const receiver = "00000000000040008000000000000001";
  const thread = "01a21400-0000-7000-8000-0000000000a1";
  const stateDir = join(rig.base, "state");
  await savePointer(stateDir, {
    id: Bun.randomUUIDv7(),
    kind: "omo-threads",
    device: "far-box",
    receiver,
    thread,
    harness: "omo",
    name: "kept",
    idempotency_key: "k-relay",
    state: "open",
    last_seen: null,
  });
  const listed = await listKnown(relayListing(), {});
  expect(listed.threads).toEqual([
    expect.objectContaining({
      thread: `${receiver}/${thread}`,
      device: receiver,
      state: "open",
      stale: true,
    }),
  ]);
  expect(await pointerStates()).toEqual(["open"]);
});

test("thread_list without thread tools lists legacy tools threads stale and open, as it always did", async () => {
  const local = await rig.thread({ mode: "print" });
  await toolsThread();
  const legacy = "01a21400-0000-7000-8000-0000000000a2";
  await savePointer(join(rig.base, "state"), {
    id: Bun.randomUUIDv7(),
    kind: "omo-threads",
    device: "far-box",
    thread: legacy,
    harness: "omo",
    name: "older",
    idempotency_key: "k-older",
    state: "open",
    last_seen: null,
  });
  const [named] = (await loadPointers(join(rig.base, "state"))).filter((p) => p.thread === "th-9");

  const listed = await listKnown(relayListing(), {});

  expect(listed.threads).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ thread: basename(local) }),
      expect.objectContaining({ thread: `far-box/${legacy}`, state: "open", stale: true }),
      expect.objectContaining({
        thread: named?.id,
        device: "far-box",
        reason: "not_a_whole_id",
        state: "open",
        stale: true,
      }),
    ]),
  );
  expect(listed.threads).toHaveLength(3);
  expect(await Bun.file(join(rig.base, `relay-bin-${relays}`, "calls")).exists()).toBe(false);
  expect(await pointerStates()).toEqual(["open", "open"]);
});

test("a tools thread stays unknown and cached while the relay cannot be read", async () => {
  await toolsThread();

  const row = only(await localNodes(relayListing(), { now }));

  expect(row).toMatchObject({ status: "unknown", freshness: "cached", model: null });
});
