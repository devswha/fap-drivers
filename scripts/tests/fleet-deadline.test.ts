import { afterEach, beforeEach, expect, test } from "bun:test";
import { getEventListeners } from "node:events";
import { join } from "node:path";
import { connect, type ToolAnswer } from "../sdk.ts";
import { savePointer } from "../src/device/pointers.ts";
import { ok, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

// Gate review 18, N6-FLEET-TIME: this machine has the same deadline as every other one. A local
// read whose thread-tools listing never answers is a row `unreachable` at that deadline.

const HERE = "desk";
const TIMEOUT_MS = 1000;

let rig: Rig;
let held: PromiseWithResolvers<ToolAnswer>;

beforeEach(() => {
  rig = makeRig({ detect: true });
  held = Promise.withResolvers<ToolAnswer>();
});

afterEach(() => {
  held.resolve({ details: { result: { kind: "ok", threads: [] } } });
  rig.dispose();
});

test("a local fleet read settles at its deadline while the tools listing is held", async () => {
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
  const asked: Record<string, unknown>[] = [];
  const entered = Promise.withResolvers<void>();
  const listing = (args: Readonly<Record<string, unknown>>): Promise<ToolAnswer> => {
    asked.push({ op: "thread_list", ...args });
    entered.resolve();
    return held.promise;
  };
  const tools = { ...toolsWith(asked), thread_list: listing };
  const env = { ...testEnv(rig), OMO_HARNESS_MACHINE: HERE };
  const client = connect({ env, home: rig.base, tools });
  const deadline = new AbortController();
  let settled = false;
  const pending = client
    .fleet({ machines: "local", timeout_ms: TIMEOUT_MS, timer: () => deadline.signal })
    .then((result) => {
      settled = true;
      return ok(result);
    });
  await entered.promise;
  expect(settled).toBe(false);
  deadline.abort();
  const fleet = await pending;
  expect(fleet.machines).toEqual([
    expect.objectContaining({
      machine: HERE,
      freshness: "unreachable",
      nodes: 0,
      error: expect.stringMatching(/^device_unavailable: /),
    }),
  ]);
}, 5000);

test("a local fleet read that answers before its deadline leaves nothing listening for it", async () => {
  const client = connect({ env: { ...testEnv(rig), OMO_HARNESS_MACHINE: HERE }, home: rig.base });
  const deadline = new AbortController();

  ok(await client.fleet({ machines: "local", timer: () => deadline.signal }));

  expect(getEventListeners(deadline.signal, "abort")).toHaveLength(0);
});
