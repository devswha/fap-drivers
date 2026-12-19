import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect } from "../sdk.ts";
import { keptBy } from "../src/core/create/create-key.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { forkIndeterminate } from "../src/core/receipts/idempotency.ts";
import { reserveSlot } from "../src/core/thread-store/slots.ts";
import { publishSteer } from "../src/core/thread-store/steers.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { turnFiles } from "../src/core/thread-store/turns.ts";
import { Refusal } from "../src/core/primitives/result.ts";
import { outcomeOf } from "../src/device/omo-outcome.ts";
import { loadPointers, readPointer, savePointer } from "../src/device/pointers.ts";
import { listToolsRows } from "../src/device/tools-list.ts";
import type { ToolCall } from "../src/device/tools-port.ts";
import { ok, quiet, testEnv, WAIT_MS } from "./support/client.ts";
import { standInOmo } from "./support/omo-stand-in.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

// A lost fork keeps its key; a key's owner and its pointer are decided together and outlive a
// close and a refused replay; a relay interrupt never ends the turn's collection; a steer is
// posted whole or not at all; a close that stopped turns says so; a list writes only what it saw.

const PROD = "00000000000040008000000000000002";
const OPENED = "01a21400-0000-7000-8000-0000000000a1";

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

const toolsClient = (tools: ReturnType<typeof toolsWith>) =>
  connect({ env: testEnv(rig), home: rig.base, tools });

const overloaded = {
  details: { result: { kind: "error", error: { code: "overloaded", message: "busy" } } },
};

test("a fork the receiver asked for and lost is unknown, whatever thread record is missing", async () => {
  const settings = toolsClient(toolsWith([])).settings;
  const input = { harness: "echo-t", fork_from: OPENED, idempotency_key: "first-key" };
  const lost = forkIndeterminate({ op: "thread_create", key: "first-key", params: input });

  const kept = await keptBy(settings, input, lost);

  const forwarded = new Refusal(lost.body.code, lost.body.message, {
    details: { ...lost.body.details, stored: null, answered_by: "device" },
  });

  expect(kept.body.details).not.toHaveProperty("stored");
  expect([outcomeOf("create", kept), outcomeOf("create", forwarded)]).toEqual([
    "unknown",
    "unknown",
  ]);
});

test("a competing create can take a fresh claim after a confirmed pre-dispatch refusal", async () => {
  const base = toolsWith([]);
  let started: () => void = () => undefined;
  const asking = new Promise<void>((resolve) => {
    started = resolve;
  });
  let answer: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let calls = 0;
  const tools = {
    ...base,
    thread_create: (async (args) => {
      calls += 1;
      if (calls > 1) return base.thread_create(args);
      started();
      await held;
      return overloaded;
    }) satisfies ToolCall,
  };
  const far = toolsClient(tools).device("far-box");
  const input = { harness: "omo", name: "twin", idempotency_key: "k" } as const;

  const first = far.thread_create(input);
  await asking;
  const retry = far.thread_create(input);
  answer();
  const [refused, winner] = await Promise.all([first, retry]);
  expect(refused).toMatchObject({ kind: "error", error: { details: { tool_code: "overloaded" } } });
  ok(winner);
  expect(calls).toBe(2);
  expect(await loadPointers(toolsClient(base).settings.stateDir)).toMatchObject([
    { name: "twin", state: "open" },
  ]);
});

test("a closed thread's key stays its create's through a refused replay of the same create", async () => {
  const base = toolsWith([]);
  let refuse = false;
  const tools = {
    ...base,
    thread_create: (async (args) =>
      refuse ? overloaded : base.thread_create(args)) satisfies ToolCall,
  };
  const client = toolsClient(tools);
  const far = client.device("far-box");
  ok(await far.thread_create({ harness: "omo", name: "initial", idempotency_key: "k" }));
  ok(await client.thread_close({ thread: "initial" }));
  refuse = true;
  await far.thread_create({ harness: "omo", name: "initial", idempotency_key: "k" });
  refuse = false;

  const other = await far.thread_create({ harness: "omo", name: "other", idempotency_key: "k" });

  expect(other).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
});

test("a pointer written before fingerprints keeps its key from a create without its name, and after its close", async () => {
  const asked: Record<string, unknown>[] = [];
  const client = toolsClient(toolsWith(asked));
  const far = client.device("far-box");
  await savePointer(client.settings.stateDir, {
    id: "01a20000-0000-7000-8000-000000000001",
    kind: "omo-threads",
    device: "far-box",
    harness: "omo",
    name: "twin",
    idempotency_key: "k",
    state: "open",
    last_seen: null,
    thread: OPENED,
  });

  const unnamed = await far.thread_create({ harness: "omo", prompt: "hi", idempotency_key: "k" });
  ok(await client.thread_close({ thread: "twin" }));
  const renamed = await far.thread_create({
    harness: "omo",
    name: "different",
    idempotency_key: "k",
  });

  expect(unnamed).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
  expect(renamed).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
  expect(asked.filter((call) => call["op"] === "thread_create")).toEqual([]);
});

test("a list writes only what it saw onto a pointer renamed meanwhile", async () => {
  const client = toolsClient(toolsWith([]));
  ok(
    await client
      .device("far-box")
      .thread_create({ harness: "omo", name: "before", idempotency_key: "k" }),
  );
  const [stale] = await loadPointers(client.settings.stateDir);
  if (stale === undefined || stale.kind !== "omo-threads") throw new Error("no tools pointer");
  await savePointer(client.settings.stateDir, { ...stale, name: "after" });

  await listToolsRows(client.settings, [stale], {});

  expect((await readPointer(client.settings.stateDir, stale.id))?.name).toBe("after");
});

test("a steer that cannot be posted whole is not posted at all", async () => {
  const dir = await rig.thread({ mode: "print" });
  const slot = await reserveSlot(dir);
  chmodSync(join(dir, "turns"), 0o555);
  const failed = await publishSteer(dir, slot, { target: TurnId("t0001"), message: "once" }).then(
    () => undefined,
    (error: unknown) => error,
  );
  chmodSync(join(dir, "turns"), 0o755);

  expect(failed).toBeInstanceOf(Error);
  expect(existsSync(turnFiles(dir, slot).steer)).toBe(false);
});

test("an interrupt while the relay turn's transcript is read never ends that turn's collection", async () => {
  const release = join(rig.base, "read-release");
  const omo = standInOmo(rig, "remote interrupt", false, {
    stdout: '{"kind":"ok","interrupted":false}',
    code: 0,
  });
  // The fake relay's switch is this process's own, so the client never hands it over.
  rig.set("FAKE_RELAY_HOLD_READ", release);
  const client = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_RELAY_POLL_MS: "0" },
    home: rig.base,
    bins: { omo },
  });
  const { thread } = ok(
    await client.device(PROD).thread_create({ harness: "omo", prompt: "hold" }),
  ).thread;
  expect(await waitForFile(`${release}.held`, WAIT_MS)).toBe(true);

  const stopped = await client.thread_interrupt({ thread });
  writeFileSync(release, "");
  const after = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));

  expect(stopped).toMatchObject({ kind: "ok", interrupted: false });
  expect(after.turn).toMatchObject({ turn_id: "t0001", status: "success" });
  await quiet(client, thread);
}, 30_000);

test("a force close that stopped the running turn before omo declined its close says so", async () => {
  rig.hold();
  const omo = standInOmo(rig, "remote close", false, {
    stdout: '{"kind":"ok","closed":false,"reason":"not_live"}',
    code: 0,
  });
  const client = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_RELAY_POLL_MS: "0" },
    home: rig.base,
    bins: { omo },
  });
  const { thread } = ok(
    await client.device(PROD).thread_create({ harness: "omo", prompt: "hold" }),
  ).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const closed = await client.thread_close({ thread, force: true });

  expect(closed).toMatchObject({
    kind: "error",
    error: { details: { reason: "close_declined", partial: true, canceled_turns: ["t0001"] } },
  });
  rig.release();
  await quiet(client, thread);
}, 30_000);
