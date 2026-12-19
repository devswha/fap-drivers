import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "../sdk.ts";
import { loadPointers } from "../src/device/pointers.ts";
import { ok, quietAll } from "./support/client.ts";
import { makeReach, type Reach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let reach: Reach;

beforeEach(() => {
  rig = makeRig();
  reach = makeReach(rig, "ssh");
});

afterEach(async () => {
  rig.release();
  await quietAll(reach.client());
  rig.dispose();
});

const pointers = () => loadPointers(join(rig.base, "state"));

// A relay harness reaches its device itself, so the SDK hands it the device and calls its hooks
// instead of creating anything on the device. The echo driver has no hooks, so a relay variant
// records each call.
const relay = (): { readonly client: Harness; readonly calls: () => unknown[] } => {
  const echo = JSON.stringify(join(import.meta.dir, "support", "echo-driver.ts"));
  const log = join(rig.base, "hooks.ndjson");
  writeFileSync(
    join(rig.base, "drivers", "relay.ts"),
    [
      'import { appendFileSync } from "node:fs";',
      `import { driver as echo } from ${echo};`,
      "const note = (host, entry) => appendFileSync(host.env.RELAY_HOOKS, JSON.stringify(entry) + '\\n');",
      "export const driver = (kit) => {",
      "  const base = echo(kit);",
      "  const capabilities = { ...base.capabilities, placement: 'relay', handover: 'native' };",
      "  return { ...base, id: 'relay', capabilities,",
      "    prepare: async (params, host) => { note(host, { hook: 'prepare', device: params.device }); return { cwd_local: false }; },",
      "    interrupt_idle: async (thread, host) => note(host, { hook: 'interrupt_idle', thread: thread.thread }),",
      "    close_thread: async (thread, host) => note(host, { hook: 'close_thread', thread: thread.thread }),",
      "    reconfigure: async (thread, change, host) => note(host, { hook: 'reconfigure', change }),",
      "  };",
      "};",
    ].join("\n"),
  );
  // The hooks' log is the fake driver's own switch here, not a handover to the device: this
  // process has the same value, and the hooks read it from the client's environment.
  rig.set("RELAY_HOOKS", log);
  return {
    client: reach.client({ RELAY_HOOKS: log }),
    calls: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line): unknown => JSON.parse(line)),
  };
};

test("a relay harness gets the device in prepare and its thread stays here", async () => {
  const { client: here, calls } = relay();

  const created = ok(
    await here.device("far-box").thread_create({ harness: "relay", cwd: "/work" }),
  );

  expect(calls()).toEqual([{ hook: "prepare", device: "far-box" }]);
  expect(created).not.toHaveProperty("device");
  expect(await pointers()).toEqual([]);
});

test("an interrupt with no runner reaches the relay harness's interrupt_idle", async () => {
  const { client: here, calls } = relay();
  const created = ok(await here.device("far-box").thread_create({ harness: "relay" }));
  const { thread } = created.thread;

  ok(await here.thread_interrupt({ thread }));

  expect(calls()).toContainEqual({ hook: "interrupt_idle", thread });
});

test("a close reaches the relay harness's close_thread", async () => {
  const { client: here, calls } = relay();
  const created = ok(await here.device("far-box").thread_create({ harness: "relay" }));
  const { thread } = created.thread;

  ok(await here.thread_close({ thread }));

  expect(calls()).toContainEqual({ hook: "close_thread", thread });
});

test("a model change on a relay thread with a session goes to its reconfigure", async () => {
  const { client: here, calls } = relay();
  const created = ok(await here.device("far-box").thread_create({ harness: "relay", prompt: "a" }));
  await quietAll(here);

  ok(await here.thread_set_model({ thread: created.thread.thread, model: "m2" }));

  expect(calls()).toContainEqual({ hook: "reconfigure", change: { kind: "model", model: "m2" } });
});
