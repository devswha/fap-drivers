import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { Harness } from "../sdk.ts";
import { contextFile } from "../src/core/drivers/context.ts";
import { CorruptStateError, now, waitForFile, writeJson } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { lockPath } from "../src/core/process/lock.ts";
import { readEntries } from "../src/core/events/transcript.ts";
import { openEventLog } from "../src/core/events/events.ts";
import { readRecord, saveRecord } from "../src/core/thread-store/store.ts";
import { runThread } from "../src/core/turn-runner/runner.ts";
import { claimTurn, finishTurn, readResult } from "../src/core/thread-store/turns.ts";
import { clientFor, ok, quietAll, WAIT_MS } from "./support/client.ts";
import { armPsGate, hidePs, startByPs } from "./support/ps-gate.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
});

afterEach(async () => {
  await quietAll(client);
  rig.dispose();
});

const codeOf = (result: { readonly kind: string; readonly error?: { readonly code: string } }) =>
  result.error?.code ?? result.kind;

const closedAtOf = (dir: string): unknown =>
  JSON.parse(readFileSync(join(dir, "thread.json"), "utf8")).closed_at;

test("a thread whose driver file changed still refuses sends, and closes with a warning that its driver was skipped", async () => {
  const dir = await rig.thread({ mode: "rpc", context: "read the memory index" });
  const thread = basename(dir);
  appendFileSync(join(rig.base, "echo-rpc.ts"), "// changed after the thread was created\n");
  const send = await client.thread_send({ thread, message: "hello" });

  const closed = await client.thread_close({ thread });

  expect(codeOf(send)).toBe("driver_changed");
  expect(closed).toMatchObject({
    kind: "ok",
    closed: true,
    reason: "closed",
    warning: expect.any(String),
  });
  expect(typeof closedAtOf(dir)).toBe("string");
  expect(existsSync(join(dir, "handover"))).toBe(false);
  expect(existsSync(contextFile(dir))).toBe(false);
});

test("a thread whose driver file was deleted closes, and a second close finds it closed", async () => {
  const dir = await rig.thread({ mode: "rpc", context: "read the memory index" });
  const thread = basename(dir);
  rmSync(join(rig.base, "echo-rpc.ts"));

  const first = await client.thread_close({ thread });
  const second = await client.thread_close({ thread });

  expect(first).toMatchObject({ kind: "ok", closed: true, reason: "closed" });
  expect(second).toMatchObject({ kind: "ok", closed: true, reason: "already_closed" });
  expect(typeof closedAtOf(dir)).toBe("string");
  expect(existsSync(contextFile(dir))).toBe(false);
});

test("an idle thread closes on a machine whose process table utility cannot be started", async () => {
  const dir = await rig.thread({ mode: "print" });
  const restore = hidePs(rig.base);

  const closed = await client.thread_close({ thread: basename(dir) }).finally(restore);

  expect(closed).toMatchObject({ kind: "ok", closed: true, reason: "closed" });
  expect(existsSync(join(dir, "handover"))).toBe(false);
});

test("a close resumed after another close finished reports the thread closed and leaves it closed", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  const thread = basename(dir);
  const lock = { at: now(), pid: process.pid, started_at: await startByPs(rig.base, process.pid) };
  await writeJson(lockPath(dir, 1), lock);
  const gate = armPsGate(rig.base, process.pid);
  try {
    const first = client.thread_close({ thread });
    expect(await waitForFile(gate.observed, WAIT_MS)).toBe(true);
    // The first close is held inside its busy check while a second one runs to its end.
    const second = await client.thread_close({ thread });
    const finished = closedAtOf(dir);
    appendFileSync(join(rig.base, "echo-rpc.ts"), "// changed after the second close\n");
    await writeJson(lockPath(dir, 1), { ...lock, released_at: now() });
    gate.open();

    const resumed = await first;

    expect(second).toMatchObject({ kind: "ok", closed: true, reason: "closed" });
    expect(resumed).toMatchObject({ kind: "ok", closed: true, reason: "already_closed" });
    expect([typeof finished, closedAtOf(dir)]).toEqual(["string", finished]);
  } finally {
    gate.close();
  }
});

test("two closes started together close the thread once and the other reports it closed", async () => {
  rig.hold();
  client = clientFor(rig);
  const { thread } = ok(await client.thread_create({ harness: "echo", prompt: "a" })).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);

  const closes = await Promise.all([
    client.thread_close({ thread, force: true }),
    client.thread_close({ thread, force: true }),
  ]);

  expect(closes.map((close) => (close.kind === "ok" ? close.reason : close.error.code))).toEqual(
    expect.arrayContaining(["closed", "already_closed"]),
  );
});

test("a record naming a handover folder outside its thread is refused and that folder kept", async () => {
  const dir = await rig.thread({ mode: "print" });
  const elsewhere = join(rig.base, "elsewhere");
  mkdirSync(elsewhere);
  const recordFile = join(dir, "thread.json");
  const record: unknown = JSON.parse(readFileSync(recordFile, "utf8"));
  writeFileSync(recordFile, JSON.stringify({ ...Object(record), handover_dir: elsewhere }));

  const caught = await client
    .thread_close({ thread: basename(dir) })
    .catch((error: unknown) => error);

  expect(caught).toBeInstanceOf(CorruptStateError);
  expect(existsSync(elsewhere)).toBe(true);
});

test("a close that died after claiming a queued turn is finished as a cancellation by the next close", async () => {
  const dir = await rig.thread({ mode: "print" });
  const thread = basename(dir);
  const turn = TurnId("t0001");
  await rig.queue(dir, "a");
  // A closer killed right after its claim: the turn is claimed to be canceled and has no result.
  await claimTurn(dir, turn, "cancel");

  const read = ok(await client.thread_read({ thread }));
  const closed = ok(await client.thread_close({ thread }));

  expect(read.turn).toMatchObject({ turn_id: "t0001", status: "canceled" });
  expect(closed).toMatchObject({ closed: true, canceled_turns: ["t0001"] });
  expect(await readResult(dir, turn)).toMatchObject({ status: "canceled" });
});

test("a close holds wait_ms to the bound a read holds it to, and a refused one leaves the thread open", async () => {
  const thread = ok(await client.thread_create({ harness: "echo" })).thread.thread;

  const refused = await Promise.all(
    [0, -5, 1.5, 600_001].map((wait_ms) =>
      client.thread_close({ thread, graceful: true, wait_ms }),
    ),
  );
  const status = ok(await client.thread_read({ thread })).thread.status;
  const closed = await client.thread_close({ thread, graceful: true, wait_ms: 600_000 });

  expect(refused.map(codeOf)).toEqual(Array.from({ length: 4 }, () => "invalid_arguments"));
  expect(status).toBe("idle");
  expect(closed).toMatchObject({ kind: "ok", closed: true, reason: "closed" });
});

for (const cut of ["queued", "claimed", "stored", "announced", "runner"]) {
  test(`cancellation at ${cut} has exactly one terminal event before archival`, async () => {
    const dir = await rig.thread({ mode: "print" });
    const thread = basename(dir);
    const turn = TurnId("t0001");
    await rig.queue(dir, "cancel me");
    if (cut === "runner") {
      const record = await readRecord(dir);
      if (!record) throw new Error("missing thread");
      await saveRecord(client.settings.stateDir, { ...record, closing_at: now() });
      await runThread(dir);
    } else {
      if (cut !== "queued") await claimTurn(dir, turn, "cancel");
      if (cut === "stored" || cut === "announced") {
        await finishTurn(dir, { turn_id: turn, status: "canceled", response: "", ended_at: now() });
      }
      if (cut === "announced")
        openEventLog(dir).end(turn, { kind: "turn_ended", status: "canceled", response: "" });
      const closed = ok(await client.thread_close({ thread, force: true }));
      expect(closed.canceled_turns).toEqual(cut === "queued" || cut === "claimed" ? [turn] : []);
    }
    expect((await readResult(dir, turn))?.status).toBe("canceled");
    const endings = async () =>
      (await readEntries(dir)).filter(
        (event) => event.turn_id === turn && event.kind === "turn_ended",
      );
    expect(await endings()).toMatchObject([{ turn_id: turn, status: "canceled", response: "" }]);
    ok(await client.thread_close({ thread, force: true }));
    expect(await endings()).toHaveLength(1);
  });
}
