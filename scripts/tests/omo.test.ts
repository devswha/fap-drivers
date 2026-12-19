import { makeReach } from "./support/reach.ts";
import { connect } from "../sdk.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runConformance } from "../conformance.ts";
import type { DeviceRow, Harness, ThreadView } from "../sdk.ts";
import { FAIL_TEXT, KIT_ENV } from "../src/conformance/protocol.ts";
import { contextFile } from "../src/core/drivers/context.ts";
import { eventsFile } from "../src/core/events/events.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { driver } from "../src/drivers/omo.ts";
import { ok, quiet, quietAll, WAIT_MS } from "./support/client.ts";
import { omoRuntime } from "./support/fake-omo-sdk.ts";
import {
  calls,
  connectOmo,
  DEVICE,
  FAKE,
  INSTANT,
  MODEL,
  named,
  omoSdk,
  ON_DEVICE,
  PROMPT,
  SELF,
  threadDirOf,
} from "./support/omo-rig.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = connectOmo(rig);
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

const threadDir = (thread: string): string => threadDirOf(rig, thread);

const connectRig = (): Harness => connectOmo(rig);

// A relay thread is a local row; a device row for its id would mean the list routed wrong.
const localRow = (rows: readonly (DeviceRow | ThreadView)[], thread: string): ThreadView => {
  const row = rows.find((each) => each.thread === thread);
  if (row === undefined || !("model" in row)) throw new Error(`no local row for ${thread}`);
  return row;
};

const create = (extra: Readonly<Record<string, unknown>> = {}) =>
  client.device(DEVICE).thread_create({ harness: "omo", prompt: PROMPT, ...extra });

const settled = async (extra: Readonly<Record<string, unknown>> = {}): Promise<string> => {
  const { thread } = ok(await create(extra)).thread;
  await quiet(client, thread);
  return thread;
};

test("the omo driver fails no conformance clause against the fake", async () => {
  const results = await runConformance(driver, {
    binary: FAKE,
    state_dir: join(rig.base, "kit"),
    env: { ...INSTANT, FAP_DRIVERS_OMO_RUNTIME: omoRuntime(join(rig.base, "kit-runtime")) },
    create: { device: DEVICE },
  });

  expect(results.filter((result) => result.verdict === "fail")).toEqual([]);
  expect(results.filter((result) => result.verdict === "not_claimed").map((r) => r.clause)).toEqual(
    ["C10-USAGE", "C11-READY"],
  );
}, 240_000);

test("a first turn opens a session, sends to it and reads the reply once the session is idle", async () => {
  const { thread } = ok(await create()).thread;

  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));

  expect(read.turn).toMatchObject({ status: "success", response: "pong" });
  // The driver reads the account's devices (who they are, then who is connected); each change
  // carries the turn's own idempotency key.
  const key = `fap-drivers/${thread}/t0001`;
  expect(calls()).toEqual([
    { method: "devices.list", args: {} },
    { method: "list", args: { all_scope: true } },
    {
      method: "create",
      args: {
        device: DEVICE,
        cwd: rig.base,
        model: MODEL,
        permission_preset: "full-access",
        idempotency_key: `${key}/open`,
      },
    },
    { method: "read", args: { thread: ON_DEVICE, all_scope: true, max_bytes: 1_048_576 } },
    {
      method: "send",
      args: { thread: ON_DEVICE, text: PROMPT, idempotency_key: `${key}/send`, all_scope: true },
    },
    { method: "list", args: { all_scope: true } },
    { method: "list", args: { all_scope: true } },
    { method: "read", args: { thread: ON_DEVICE, all_scope: true, max_bytes: 1_048_576 } },
  ]);
});

test("a read-only thread opens its session with omo's read-only preset", async () => {
  await settled({ permission_preset: "read-only" });

  expect(named("create")).toEqual([expect.objectContaining({ permission_preset: "read-only" })]);
});

test("the second turn reuses the session and only the first message carries the parent pointer", async () => {
  const thread = await settled({ parent: { thread: "parent-session" } });
  const pointer = readFileSync(contextFile(threadDir(thread)), "utf8");
  ok(await client.thread_send({ thread, message: "b" }));
  await quiet(client, thread);

  const sends = named("send");

  expect(named("create")).toHaveLength(1);
  expect(sends.map((args) => args["thread"])).toEqual([ON_DEVICE, ON_DEVICE]);
  expect(pointer).not.toBe("");
  expect(sends[0]?.["text"]).toBe(`${pointer}\n\n${PROMPT}`);
  expect(sends[1]?.["text"]).toBe("b");
}, 60_000);

test("a model switch the device refuses returns its refusal and keeps the stored model", async () => {
  const thread = await settled();

  const refused = await client.thread_set_model({ thread, model: "anthropic/claude-haiku-5-5" });

  const rows = ok(await client.thread_list({})).threads;
  expect(refused).toMatchObject({
    kind: "error",
    error: { code: "unsupported", message: expect.stringContaining("cannot switch") },
  });
  expect(named("set_model")).toEqual([
    { thread: ON_DEVICE, model: "anthropic/claude-haiku-5-5", all_scope: true },
  ]);
  expect(localRow(rows, thread).model).toBe(MODEL);
}, 60_000);

test("a reasoning change on an open session is unsupported and keeps the stored level", async () => {
  const thread = await settled({ reasoning: "low" });

  const refused = await client.thread_set_reasoning({ thread, level: "high" });

  const rows = ok(await client.thread_list({})).threads;
  expect(refused).toMatchObject({
    kind: "error",
    error: {
      code: "unsupported",
      next_action: "close this thread and create one with the reasoning you want",
    },
  });
  expect(localRow(rows, thread).reasoning).toBe("low");
  expect(named("create")[0]).toMatchObject({ reasoning: "low" });
});

test("an interrupt during a turn interrupts the session on its device", async () => {
  rig.hold();
  client = connectRig();
  const { thread } = ok(await create()).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const stopped = ok(await client.thread_interrupt({ thread }));

  expect(stopped.status).toBe("interrupted");
  expect(named("interrupt")).toEqual([
    {
      thread: ON_DEVICE,
      all_scope: true,
      idempotency_key: `fap-drivers/${thread}/t0001/interrupt/1`,
    },
  ]);
});

test("keysFile holds valid JSON with the send key before heldFile appears", async () => {
  rig.hold();
  client = connectRig();
  const created = ok(await client.device(DEVICE).thread_create({ harness: "omo", prompt: PROMPT }));
  const { thread } = created.thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  const keysPath = join(rig.base, "fake-idempotency-keys.json");
  const parsed: unknown = JSON.parse(readFileSync(keysPath, "utf8"));
  expect(parsed).toMatchObject({
    [`fap-drivers/${thread}/t0001/send`]: {
      text: PROMPT,
    },
  });
});

test("closing the thread closes the session on the device", async () => {
  const thread = await settled();

  ok(await client.thread_close({ thread }));

  expect(named("close")).toEqual([{ thread: ON_DEVICE, all_scope: true }]);
});

test("an offline device is refused before any thread or turn exists", async () => {
  writeFileSync(join(rig.base, "fake-relay-offline"), DEVICE);

  const refused = await create();

  expect(refused).toMatchObject({ kind: "error", error: { code: "device_unavailable" } });
  expect(ok(await client.thread_list({})).threads).toEqual([]);
  expect(calls().map((call) => call.method)).toEqual(["devices.list", "list"]);
});

test("a device name resolves to its one id; an ambiguous or unknown name is refused", async () => {
  const roster = makeReach(rig, "hc");
  client = connect({ env: { ...roster.env, ...omoSdk(rig) }, home: rig.base, bins: { omo: FAKE } });
  const { thread } = ok(await client.device("host").thread_create({ harness: "omo" })).thread;

  const ambiguous = await client.device("build-box").thread_create({ harness: "omo" });
  const unknown = await client.device("nowhere").thread_create({ harness: "omo" });

  const stored: unknown = JSON.parse(readFileSync(join(threadDir(thread), "thread.json"), "utf8"));
  expect(stored).toMatchObject({ device: "00000000000040008000000000000003" });
  expect(ambiguous).toMatchObject({
    kind: "error",
    error: {
      code: "ambiguous_target",
      details: { candidates: [DEVICE, "00000000000040008000000000000004"] },
    },
  });
  expect(unknown).toMatchObject({ kind: "error", error: { code: "device_unavailable" } });
});

test("a relay device is named as the relay names it, spaces included", async () => {
  const desktop = client.device("OmO Desktop on host");

  const { thread } = ok(await desktop.thread_create({ harness: "omo" })).thread;
  const process = await desktop.thread_create({ harness: "echo" });

  const stored: unknown = JSON.parse(readFileSync(join(threadDir(thread), "thread.json"), "utf8"));
  expect(stored).toMatchObject({ device: SELF });
  expect(process).toMatchObject({ kind: "ok", thread: { harness: "echo", cwd: rig.base } });
});

test("a thread created on this machine runs on the relay's own device, in the caller's folder", async () => {
  const { thread } = ok(await client.thread_create({ harness: "omo", prompt: PROMPT })).thread;
  await quiet(client, thread);

  const stored: unknown = JSON.parse(readFileSync(join(threadDir(thread), "thread.json"), "utf8"));
  expect(stored).toMatchObject({ device: SELF });
  expect(named("create")[0]).toMatchObject({ device: SELF, cwd: rig.base });
});

test("on this machine a cwd that is no folder here is refused, as for any local harness", async () => {
  const cwd = join(rig.base, "no-such-folder");

  const refused = await client.thread_create({ harness: "omo", cwd });
  const elsewhere = await client.device(DEVICE).thread_create({ harness: "omo", cwd });

  expect(refused).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } });
  expect(elsewhere.kind).toBe("ok");
});

test("read, send, events and close on the same device client stay on the relay thread", async () => {
  const box = client.device(DEVICE);
  const { thread } = ok(
    await box.thread_create({ harness: "omo", name: "rel-box", prompt: PROMPT }),
  ).thread;

  const first = ok(await box.thread_read({ thread, wait_ms: WAIT_MS }));
  ok(await box.thread_send({ thread: "rel-box", message: "second" }));
  const events = [];
  for await (const event of box.events({ thread: "rel-box", replay: true, until_idle: true })) {
    events.push(event);
  }
  const closed = ok(await box.thread_close({ thread }));

  expect(first.turn).toMatchObject({ status: "success", response: "pong" });
  expect(events.map((event) => event.kind)).toContain("turn_ended");
  expect(closed).toMatchObject({ closed: true });
}, 60_000);

test("a device that goes offline during a turn is noted in the events and the turn goes on", async () => {
  const { thread } = ok(await client.device(DEVICE).thread_create({ harness: "omo" })).thread;
  writeFileSync(join(rig.base, "fake-relay-offline"), DEVICE);

  ok(await client.thread_send({ thread, message: PROMPT }));
  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));

  expect(read.turn).toMatchObject({ status: "success", response: "pong" });
  expect(readFileSync(eventsFile(threadDir(thread)), "utf8")).toContain('"text":"device offline"');
});

test("a send the device refuses ends the turn with the refusal's reason", async () => {
  rig.set(KIT_ENV.mode, "fail");
  client = connectRig();
  const { thread } = ok(await create()).thread;

  const read = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));

  expect(read.turn).toMatchObject({ status: "error", error: FAIL_TEXT });
});
