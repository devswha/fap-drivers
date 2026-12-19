import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import type { ThreadTools, ToolAnswer } from "../sdk.ts";
import { resolveSettings } from "../src/core/env-secrets/env.ts";
import { localNodes, scanLocal } from "../src/core/fleet/fleet.ts";
import { assemble } from "../src/core/fleet/fleet-tree.ts";
import { loadPointers, removePointer, savePointer } from "../src/device/pointers.ts";
import { createWithTools } from "../src/device/tools-create.ts";
import { testEnv } from "./support/client.ts";
import { fleetSettings, MACHINE, node, now, threadIn } from "./support/fleet-fixture.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { FIXTURE_DEVICE } from "./support/thread-tools.ts";

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

// The fleet fixture also lists a legacy session named th-1.
const toolsListing = (status: string): ThreadTools => {
  const answer = async (result: Record<string, unknown>): Promise<ToolAnswer> => ({
    details: { result: { kind: "ok", ...result } },
  });

  return {
    thread_create: async () => {
      return answer({
        thread: {
          thread: Bun.randomUUIDv7(),
          device: FIXTURE_DEVICE,
          name: "p",
          status: "running",
        },
      });
    },
    thread_list: async () => answer({ threads: [{ thread: "th-1", status, model: "m-live" }] }),
    thread_send: async () => answer({}),
    thread_read: async () => answer({ items: [] }),
    thread_interrupt: async () => answer({}),
    thread_close: async () => answer({ closed: true }),
  };
};

const sessionChild = (session: string) =>
  threadIn(rig, () => ({
    origin: {
      by: { kind: "omo_session", id: `session:${session}`, machine: MACHINE },
      parent: `session:${session}`,
      root: `session:${session}`,
      ancestors: [`session:${session}`],
      truncated: false,
      via: "local",
      recorded_at: "2026-11-24T00:00:00.000Z",
    },
  }));

test("a tools thread its tools list as running is a live row, and its session's child hangs under it", async () => {
  await savePointer(join(rig.base, "state"), {
    id: Bun.randomUUIDv7(),
    kind: "omo-threads",
    device: "local",
    harness: "omo",
    name: "planner",
    idempotency_key: "k1",
    state: "open",
    last_seen: null,
    thread: "th-1",
  });
  const child = await sessionChild("th-1");
  const tooled = resolveSettings({
    env: { ...testEnv(rig), FAP_DRIVERS_MACHINE: MACHINE },
    tools: toolsListing("running"),
  });

  const snapshot = assemble([], await localNodes(tooled, { now }), now);

  const row = (id: string) => snapshot.nodes.find((each) => each.thread === id);
  expect(row("th-1")).toMatchObject({ status: "running", freshness: "live", model: "m-live" });
  expect(row(child.id)).toMatchObject({ parent: node("th-1"), ancestors: [node("th-1")] });
  expect(row("th-1")?.children).toEqual([node(child.id)]);
  expect(snapshot.external).toEqual([]);
});

test("a closed tools thread still leads its session's child to the chain above it", async () => {
  const top = await threadIn(rig);
  const env = { ...testEnv(rig), FAP_DRIVERS_MACHINE: MACHINE, FAP_DRIVERS_THREAD: top.id };
  const tools = toolsListing("idle");
  const made = await createWithTools(resolveSettings({ env, tools }), tools, {
    harness: "omo",
    name: "child",
  });
  const stateDir = join(rig.base, "state");
  for (const pointer of await loadPointers(stateDir)) await removePointer(stateDir, pointer);
  const child = await sessionChild(made.thread.thread);

  const scan = await scanLocal(fleetSettings(rig), { now });
  const snapshot = assemble([], scan.nodes, now, scan.aliases);

  const row = snapshot.nodes.find((each) => each.thread === child.id);
  expect(row).toMatchObject({
    parent: node(made.thread.thread),
    ancestors: [node(top.id), node(made.thread.thread)],
    root: node(top.id),
  });
  expect(row?.origin.parent).toBe(`session:${made.thread.thread}`);
});
