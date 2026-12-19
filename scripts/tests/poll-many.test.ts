import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { utimesSync } from "node:fs";
import { basename } from "node:path";
import { host } from "../sdk.ts";
import { systemWatching } from "../src/core/disk/tail.ts";
import { eventsFile, openEventLog } from "../src/core/events/events.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { claimLock, releaseLock } from "../src/core/process/lock.ts";
import { ledgerPath } from "../src/core/process/writer-ledger.ts";
import { admit } from "../src/core/process/writers.ts";
import { claimTurn, finishTurn } from "../src/core/thread-store/turns.ts";
import { clientFor } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

const turn = TurnId("t0001");
test("a batch checks workspace scope separately for each selector", async () => {
  const thread = basename(await rig.thread({ mode: "print" }));
  const settings = { ...clientFor(rig).settings, workspace: "/another-workspace" };
  const spec = { thread, byId: true, from_seq: 0 };
  expect(await host.poll_many(settings, [spec, { ...spec, all_scope: true }], 0)).toEqual([
    { thread, error: expect.objectContaining({ code: "scope_denied" }) },
    { thread, active: false, seq: 0, events: [] },
  ]);
});

const liveLock = () => ({ pid: process.pid, at: new Date().toISOString() });
const openThread = async (state: "running" | "queued") => {
  const dir = await rig.thread({ mode: "print" });
  await claimLock(dir, liveLock());
  const request = await rig.queue(dir, "quiet");
  if (state === "running") await claimTurn(dir, request.turn_id);
  return dir;
};

test("a stale pointer returns its refusal while a quiet sibling has a queued turn", async () => {
  const dir = await openThread("queued");
  const settings = clientFor(rig).settings;
  const thread = basename(dir);
  const stale = crypto.randomUUID();
  using timer = spyOn(systemWatching, "after");
  timer.mockImplementation(() => {
    throw new Error("waited instead of returning a refusal");
  });
  const specs = [stale, thread].map((id) => ({ thread: id, byId: true }));
  expect(await host.poll_many(settings, specs, 60_000)).toEqual([
    {
      thread: stale,
      error: expect.objectContaining({ code: "not_found", details: { reason: "no_thread" } }),
    },
    { thread, seq: 0, events: [], active: true },
  ]);
});

// Deliver exactly one filesystem notice, after the reader actually starts waiting. Time never
// advances, so a deadline or a periodic rescan cannot stand in for a missed notice.
const onWait = async <T>(
  path: string,
  change: () => void | Promise<void>,
  poll: () => Promise<T>,
) => {
  const notices = new Map<string, () => void>();
  using watches = spyOn(systemWatching, "watch");
  watches.mockImplementation((file, poke) => {
    notices.set(file, poke);
    return {
      close: () => {
        notices.delete(file);
      },
    };
  });
  let timer: AbortSignal | undefined;
  using waits = spyOn(systemWatching, "after");
  waits.mockImplementation(async (_ms, signal) => {
    if (timer !== undefined) throw new Error("the poll waited again after the selected change");
    timer = signal;
    const wake = notices.get(path);
    if (wake === undefined) throw new Error(`no watch for ${path}`);
    await change();
    wake();
    if (!signal?.aborted) throw new Error("notice did not cancel the rescan");
  });
  const result = await poll();
  expect(timer?.aborted).toBe(true);
  expect(notices.size).toBe(0);
  return result;
};

for (const change of ["event", "idle"] as const)
  test(`a second active thread's ${change} wakes the whole batch without waiting for the first`, async () => {
    const settings = clientFor(rig).settings;
    const left = await openThread("queued");
    const right = await openThread("running");
    await Bun.write(eventsFile(right), "");
    const specs = [left, right].map((dir) => ({ thread: basename(dir), byId: true }));
    const rows = await onWait(
      change === "event" ? eventsFile(right) : right,
      async () => {
        if (change === "event")
          openEventLog(right).append(turn, { kind: "assistant", text: "awake" });
        else {
          await finishTurn(right, {
            turn_id: turn,
            status: "success",
            response: "",
            ended_at: new Date().toISOString(),
          });
          await releaseLock(right, 1, liveLock());
        }
      },
      () => host.poll_many(settings, specs, 60_000),
    );
    expect(rows).toEqual([
      { thread: basename(left), active: true, seq: 0, events: [] },
      {
        thread: basename(right),
        active: change === "event",
        seq: change === "event" ? 1 : 0,
        events: change === "event" ? [expect.objectContaining({ text: "awake" })] : [],
      },
    ]);
  });

test("legacy single poll waits on an idle thread without until_idle", async () => {
  const dir = await rig.thread({ mode: "print" });
  const settings = clientFor(rig).settings;
  const result = await onWait(
    dir,
    () => openEventLog(dir).append(turn, { kind: "assistant", text: "after idle" }),
    () => host.poll(settings, { thread: basename(dir), byId: true }, 60_000),
  );
  expect(result).toEqual({ seq: 1, events: [expect.objectContaining({ text: "after idle" })] });
});

test("a parked sibling's writer wakes a quiet active-only long poll", async () => {
  const active = await openThread("running");
  const parked = await rig.thread({ mode: "print" });
  const settings = clientFor(rig).settings;
  const spec = { thread: basename(active), byId: true };
  (await admit(parked)).release();
  const ledger = ledgerPath(parked);
  utimesSync(ledger, 1, 1);
  const [initial] = await host.poll_many(settings, [spec], 0, "initial");
  if (!initial || !("wake_token" in initial)) throw new Error("missing wake token");
  const rows = await onWait(
    ledger,
    async () => {
      (await admit(parked)).release();
    },
    () => host.poll_many(settings, [spec], 60_000, initial.wake_token),
  );
  expect(rows).toEqual([
    { thread: spec.thread, seq: 0, events: [], active: true, wake_token: expect.any(String) },
  ]);
  expect(rows[0]).not.toHaveProperty("wake_token", initial.wake_token);
});

test("a snapshot does not acknowledge a ledger write made during its own recovery", async () => {
  const active = await openThread("running");
  const recovering = await rig.thread({ mode: "print" });
  await claimLock(recovering, { at: "2000-01-01T00:00:00Z" });
  const settings = clientFor(rig).settings;
  const spec = { thread: basename(active), byId: true };
  const [initial] = await host.poll_many(settings, [spec], 0, "initial");
  if (!initial || !("wake_token" in initial)) throw new Error("missing wake token");
  const before = initial.wake_token;
  const snapshot = await host.poll_many(
    settings,
    [spec, { ...spec, thread: basename(recovering) }],
    0,
    before,
  );
  expect(snapshot.map((row) => ("wake_token" in row ? row.wake_token : undefined))).toEqual([
    before,
    before,
  ]);

  using timer = spyOn(systemWatching, "after");
  timer.mockImplementation(() => {
    throw new Error("missed the write before arming");
  });
  const next = await host.poll_many(settings, [spec], 60_000, before);
  expect(next[0]).not.toHaveProperty("wake_token", before);
  expect(next).toEqual([
    { thread: spec.thread, seq: 0, active: true, events: [], wake_token: expect.any(String) },
  ]);
});

test("a quiet active batch returns on its deadline without a filesystem notice", async () => {
  const dir = await openThread("running");
  const thread = basename(dir);
  const settings = clientFor(rig).settings;
  let now = 100;
  using clock = spyOn(systemWatching, "now");
  clock.mockImplementation(() => now);
  using timer = spyOn(systemWatching, "after");
  timer.mockImplementation((ms) => {
    now += ms;
    return Promise.resolve();
  });
  expect(await host.poll_many(settings, [{ thread, byId: true }], 17)).toEqual([
    { thread, active: true, seq: 0, events: [] },
  ]);
  expect(now).toBe(117);
});

test("a writer with no open turn is inactive but prevents an idle event", async () => {
  const dir = await rig.thread({ mode: "print" });
  const thread = basename(dir);
  const settings = clientFor(rig).settings;
  const spec = { thread, byId: true, until_idle: true };
  const writer = await admit(dir);
  try {
    expect(await host.poll_many(settings, [spec], 0)).toEqual([
      { thread, active: false, seq: 0, events: [] },
    ]);
  } finally {
    writer.release();
  }
  expect(await host.poll_many(settings, [spec], 0)).toEqual([
    { thread, active: false, seq: 0, events: [{ kind: "idle" }] },
  ]);
});

test("failure to arm a later path releases the watches already open", async () => {
  const dir = await rig.thread({ mode: "print" });
  const settings = clientFor(rig).settings;
  let live = 0;
  using watcher = spyOn(systemWatching, "watch");
  watcher.mockImplementation(() => {
    if (live) throw new Error("watch failed");
    live++;
    return {
      close: () => {
        live--;
      },
    };
  });
  const failure: unknown = await host
    .poll_many(settings, [{ thread: basename(dir), byId: true }], 10)
    .catch((error: unknown) => error);
  expect(failure).toEqual(new Error("watch failed"));
  expect(live).toBe(0);
});
