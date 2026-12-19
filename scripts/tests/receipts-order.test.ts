import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { connect } from "../sdk.ts";
import { now, waitForFile, writeJson } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { lockPath, processStart } from "../src/core/process/lock.ts";
import { interruptThread } from "../src/core/calls/stop.ts";
import { claimTurn, finishTurn, turnFiles } from "../src/core/thread-store/turns.ts";
import { loadPointers, savePointer } from "../src/device/pointers.ts";
import type { ToolCall } from "../src/device/tools-port.ts";
import { ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { FAKE_OMO, omoClient, standInOmo } from "./support/omo-stand-in.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { toolsWith } from "./support/thread-tools.ts";

// Who raised a refusal decides what it means; a used create key keeps its owner through a close;
// only the key's owner is ever taken for an earlier create; an interrupt's own answer is judged
// apart from the turn's end.

const PROD = "00000000000040008000000000000002";
const OPENED = "01a21400-0000-7000-8000-0000000000a1";
const T1 = TurnId("t0001");
const unknown = { kind: "error", error: { details: { reason: "delivery_unknown" } } };

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

const launcherMissing =
  '{"kind":"error","error":{"code":"unsupported","message":"hc is not on PATH.","details":{"reason":"program_missing","program":"hc"}}}';

for (const op of ["thread_send", "thread_create"] as const) {
  test(`a ${op} the device stored and then answered program_missing for is unknown, its key kept`, async () => {
    const reach = makeReach(rig, "hc");
    const client = reach.client();
    const made = ok(await client.device("far-box").thread_create({ harness: "echo", prompt: "a" }));
    await quietAll(reach.there);
    const hc = join(rig.base, "reach-bin", "hc");
    const PATH = reach.program(
      "hc",
      `out=$("${hc}" "$@"); code=$?\ncase "$*" in *${op}*) printf '%s' '${launcherMissing}'; exit 0;; esac\nprintf '%s' "$out"; exit $code`,
    );
    const later = reach.client({ PATH });

    const answer =
      op === "thread_send"
        ? await later.thread_send({ thread: made.thread.thread, message: "once" })
        : await later.device("far-box").thread_create({ harness: "echo", prompt: "b" });
    await quietAll(reach.there);

    const threads = ok(await reach.there.thread_list({ all_scope: true })).threads;
    expect(answer).toMatchObject(unknown);
    if (op === "thread_send") {
      expect(threads).toMatchObject([{ turns: 2 }]);
    } else {
      expect(threads).toHaveLength(2);
      expect(answer).toMatchObject({ error: { details: { idempotency_key: expect.any(String) } } });
      expect(await loadPointers(client.settings.stateDir)).toHaveLength(2);
    }
  });
}

test("a pointer written before fingerprints keeps its key from a create of another harness", async () => {
  const tools = toolsWith([]);
  const client = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_TRANSPORT: "hc" },
    home: rig.base,
    tools,
  });
  const legacy = {
    id: "01a20000-0000-7000-8000-000000000001",
    kind: "omo-threads",
    device: "far-box",
    harness: "omo",
    name: "target",
    idempotency_key: "k",
    state: "open",
    last_seen: null,
    thread: OPENED,
  } as const;
  await savePointer(client.settings.stateDir, legacy);

  const echo = await client
    .device("far-box")
    .thread_create({ harness: "echo", name: "target", idempotency_key: "k" });

  expect(echo).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
  expect(await loadPointers(client.settings.stateDir)).toMatchObject([
    { id: legacy.id, thread: OPENED },
  ]);
});

test("a create key whose thread was closed is still that create's", async () => {
  const client = connect({
    env: { ...testEnv(rig), FAP_DRIVERS_TRANSPORT: "hc" },
    home: rig.base,
    tools: toolsWith([]),
  });
  const far = client.device("far-box");
  ok(await far.thread_create({ harness: "omo", name: "target", idempotency_key: "k" }));
  ok(await client.thread_close({ thread: "target" }));

  const echo = await far.thread_create({ harness: "echo", name: "target", idempotency_key: "k" });

  expect(echo).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
});

test("a draft another create saved but never claimed is not taken for the key's create", async () => {
  const client = connect({ env: testEnv(rig), home: rig.base, tools: toolsWith([]) });
  const far = client.device("far-box");
  const input = { harness: "omo", name: "twin", idempotency_key: "k" } as const;
  const first = ok(await far.thread_create(input));
  const owner = "pointer" in first ? first.pointer : "";
  const [stored] = await loadPointers(client.settings.stateDir);
  if (stored === undefined) throw new Error("the first create left no pointer");
  // As a create that lost the key's claim leaves its draft for a moment before removing it.
  const draft = {
    ...stored,
    id: "01a20000-0000-7000-8000-000000000002",
    state: "pending",
  } as const;
  await savePointer(client.settings.stateDir, draft);

  const again = ok(await far.thread_create(input));

  expect("pointer" in again ? again.pointer : "").toBe(owner);
});

test("a replay after close cannot bring back the pointer shared by overlapping creates", async () => {
  const asked: Record<string, unknown>[] = [];
  const base = toolsWith(asked);
  let answer: () => void = () => undefined;
  let creating: () => void = () => undefined;
  const asking = new Promise<void>((resolve) => {
    creating = resolve;
  });
  const held = new Promise<void>((resolve) => {
    answer = resolve;
  });
  let calls = 0;
  const tools = {
    ...base,
    thread_create: (async (args) => {
      calls += 1;
      if (calls === 1) {
        creating();
        await held;
      }
      return base.thread_create(args);
    }) satisfies ToolCall,
  };
  const client = connect({ env: testEnv(rig), home: rig.base, tools });
  const input = { harness: "omo", name: "job", idempotency_key: "k" } as const;
  const replay = client.device("far-box").thread_create(input);
  await asking;
  const retry = client.device("far-box").thread_create(input);
  answer();
  const winner = ok(await replay);
  expect(ok(await retry)).toEqual(winner);
  ok(await client.thread_close({ thread: "job" }));
  expect(ok(await client.device("far-box").thread_create(input))).toEqual(winner);
  expect(calls).toBe(1);

  expect(await loadPointers(client.settings.stateDir)).toEqual([]);
});

test("an interrupt whose command never answers is unknown, and the turn runs on to its end", async () => {
  rig.hold();
  // An omo whose interrupt command takes the call and never answers.
  const omo = standInOmo(rig, "remote interrupt", false, { code: 0 });
  writeFileSync(
    omo,
    `#!/bin/sh\ncase "$*" in *"remote interrupt"*) exec sleep 600;; esac\nexec "${FAKE_OMO}" "$@"\n`,
  );
  const client = omoClient(rig, omo);
  const { thread } = ok(
    await client.device(PROD).thread_create({ harness: "omo", prompt: "hold" }),
  ).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const stopped = await client.thread_interrupt({ thread });
  const during = ok(await client.thread_read({ thread }));
  rig.release();
  const after = ok(await client.thread_read({ thread, wait_ms: WAIT_MS }));

  expect(stopped).toMatchObject(unknown);
  expect(during.turn).toMatchObject({ turn_id: "t0001", status: "running" });
  expect(after.turn).toMatchObject({ turn_id: "t0001", status: "success" });
  await quiet(client, thread);
}, 30_000);

test("an interrupt whose answer was lost is unknown even when the turn ended on its own first", async () => {
  const client = connect({ env: testEnv(rig), home: rig.base });
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "a");
  await claimTurn(dir, T1);
  const started_at = await processStart(process.pid);
  await writeJson(lockPath(dir, 1), { at: now(), pid: process.pid, started_at, turn_id: T1 });
  const files = turnFiles(dir, T1);

  // Its refusal is taken as it comes, whichever write wakes it first.
  const stopping = interruptThread(client.settings, { thread: basename(dir) }).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(await waitForFile(files.interrupt, WAIT_MS)).toBe(true);
  await writeJson(files.interrupt_answer, { interrupted: false, error: "interrupt: no answer" });
  await finishTurn(dir, { turn_id: T1, status: "success", response: "done", ended_at: now() });

  const refused = await stopping;

  expect(refused).toMatchObject({
    body: { code: "device_unavailable", details: { reason: "delivery_unknown" } },
  });
}, 30_000);
