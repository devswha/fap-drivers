import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect } from "../sdk.ts";
import { loadRecords, readRecord, threadPath } from "../src/core/thread-store/store.ts";
import { loadPointers } from "../src/device/pointers.ts";
import { clientFor, ok, refusal } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

// thread_create's `checks`: kept in the thread's record with each cwd resolved, refused when a
// check could not be run, and refused on a route whose runner is not ours.

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

test("a create keeps its checks in the thread record, each cwd resolved against the thread's", async () => {
  const client = clientFor(rig);
  const unit = { id: "unit", command: "bun test", inputs: ["src/**/*.ts"] };
  const docs = { id: "docs", command: "bun run docs", cwd: "docs", timeout_ms: 1_000 };

  const created = ok(await client.thread_create({ harness: "echo", checks: [unit, docs] }));

  const record = await readRecord(threadPath(client.settings.stateDir, created.thread.thread));
  const cwd = created.thread.cwd;
  expect(record?.checks).toEqual([
    { ...unit, cwd },
    { ...docs, cwd: `${cwd}/docs` },
  ]);
});

test.each([
  [
    "a repeated id",
    [
      { id: "a", command: "x" },
      { id: "a", command: "y" },
    ],
  ],
  ["an empty command", [{ id: "a", command: " " }]],
  ["a timeout of zero", [{ id: "a", command: "x", timeout_ms: 0 }]],
  ["a check without a command", [{ id: "a" }]],
])("a create whose checks hold %s is refused", async (_, checks) => {
  const client = clientFor(rig);

  const answer = await client.call("thread_create", { harness: "echo", checks });

  expect(refusal(answer)).toEqual({ code: "invalid_arguments", reason: undefined });
});

const CHECKS = [{ id: "unit", command: "bun test" }];

test.each([["here"], ["on a device"]])(
  "an omo create through the caller's thread tools %s refuses checks before calling them",
  async (where) => {
    const calls: Record<string, unknown>[] = [];
    const reach = makeReach(rig, "hc");
    const client = connect({ env: reach.env, home: rig.base, tools: toolsWith(calls) });
    const asked = { harness: "omo", name: "planner", checks: CHECKS };

    const answer =
      where === "here"
        ? await client.thread_create(asked)
        : await client.device("far-box").thread_create(asked);

    expect(refusal(answer)).toEqual({ code: "unsupported", reason: "checks_unsupported" });
    expect(calls).toEqual([]);
    expect(await loadPointers(client.settings.stateDir)).toEqual([]);
  },
);

test("a relay harness create on a device refuses checks and makes nothing", async () => {
  const reach = makeReach(rig, "hc");
  const client = reach.client();

  const answer = await client
    .device("far-box")
    .thread_create({ harness: "omo", name: "relayed", checks: CHECKS });

  expect(refusal(answer)).toEqual({ code: "unsupported", reason: "checks_unsupported" });
  expect(await loadRecords(client.settings.stateDir)).toEqual([]);
  expect(await loadPointers(client.settings.stateDir)).toEqual([]);
});
