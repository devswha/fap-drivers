import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as disk from "../src/core/disk/files.ts";
import * as store from "../src/core/thread-store/store.ts";
import { armInterrupt } from "../src/core/turn-runner/turn-interrupt.ts";
import { systemWatching } from "../src/core/disk/tail.ts";
import { systemChecks } from "../src/core/checks/check-exec.ts";
import { bellSocket } from "../src/core/thread-store/inbox-bell.ts";
import { readRecord } from "../src/core/thread-store/store.ts";
import { openTurn, turnFiles } from "../src/core/thread-store/turns.ts";
import { runTurn, type TurnJob } from "../src/core/turn-runner/turn.ts";
import type { TurnIo } from "../src/driver-kit/contract.ts";
import { kit } from "../src/driver-kit/kit.ts";
import { driverRpc } from "./support/echo-driver.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
let dir: string;
beforeEach(async () => {
  rig = makeRig();
  dir = await rig.thread({ mode: "rpc" });
});
afterEach(() => rig.dispose());

const jobFor = async (step: (io: TurnIo) => void): Promise<TurnJob> => {
  const record = await readRecord(dir);
  if (!record) throw new Error("missing thread");
  return {
    record,
    request: await openTurn(dir, { message: "hello", model: "m1" }),
    json_schema: undefined,
    lifetime: {
      env: {},
      machine: "test-machine",
      handed: {},
      threadDir: dir,
      driver: driverRpc(kit),
      log: { append: () => undefined, end: () => false },
      killAfterMs: 10000,
      checks: systemChecks,
      children: new Set(),
      turn: undefined,
      setLock: () => undefined,
      release: async () => undefined,
    },
    conversation: {
      run: async (_, io) => {
        step(io);
        return { status: "success", response: "ok" };
      },
      close: async () => undefined,
    },
  };
};

const run = async (step: (io: TurnIo) => void): Promise<void> => {
  await runTurn(await jobFor(step));
};

test("a late first reader cannot publish a controls bell for an ended turn", async () => {
  const saved = Promise.withResolvers<TurnIo["controls"]>();
  await run((io) => saved.resolve(io.controls));
  const reader = (await saved.promise)[Symbol.asyncIterator]();
  expect(bellSocket(dir, "controls")).toBeUndefined();
  expect((await reader.next()).done).toBe(true);
});

test("failure removing the steer bell still retires the controls bell", async () => {
  const file = join(dir, "turns", ".inbox");
  let opened = false;
  try {
    const error = await run((io) => {
      io.controls[Symbol.asyncIterator]();
      opened = bellSocket(dir, "controls") !== undefined;
      // Make unlink fail only for the inbox pointer, not for the socket or controls.
      unlinkSync(file);
      mkdirSync(file);
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/directory|EISDIR|EPERM/i);
    expect(opened).toBe(true);
    expect(bellSocket(dir, "controls")).toBeUndefined();
  } finally {
    rmdirSync(file);
  }
});

for (const failure of ["history", "bell"]) {
  test(`failed ${failure} preparation leaves no active turn watches or inbox`, async () => {
    const pointer = join(dir, "turns", ".inbox");
    if (failure === "history") {
      const prior = await openTurn(dir, { message: "prior", model: "m1" });
      writeFileSync(turnFiles(dir, prior.turn_id).result, "{");
    } else mkdirSync(pointer, { recursive: true });
    const watch = systemWatching.watch;
    const active = new Set<string>();
    const spy = spyOn(systemWatching, "watch").mockImplementation((path, poke) => {
      const handle = watch(path, poke);
      active.add(path);
      return {
        close: () => {
          active.delete(path);
          handle.close();
        },
      };
    });
    let dispatched = false;
    try {
      const error = await run(() => {
        dispatched = true;
      }).catch((cause: unknown) => cause);
      expect(String(error)).toMatch(
        failure === "history" ? /is not valid JSON/ : /directory|EISDIR/i,
      );
      expect(dispatched).toBe(false);
      if (failure === "history") expect(bellSocket(dir)).toBeUndefined();
      expect([...active]).toEqual([]);
    } finally {
      spy.mockRestore();
      if (failure === "bell") rmdirSync(pointer);
    }
  });
}

for (const reason of ["declined", "uncertain"]) {
  test(`interrupt retry gets a fresh signal after the ${reason} answer`, async () => {
    const job = await jobFor(() => undefined);
    const files = turnFiles(dir, job.request.turn_id);
    const write = disk.writeJson;
    await write(files.interrupt, { at: disk.now() });
    const interrupt = armInterrupt(job);
    interrupt.taken();
    const first = interrupt.signal();
    let readyAtPublication = false;
    const publish = spyOn(disk, "writeJson").mockImplementation(async (path, value, format) => {
      await write(path, value, format);
      if (path !== files.interrupt_answer) return;
      // Freeze the runner after the rename. A caller observing this answer can
      // immediately remove it and post another marker, just as stopRunning does.
      readyAtPublication = interrupt.signal() !== first && !interrupt.signal().aborted;
      unlinkSync(path);
      await write(files.interrupt, { at: disk.now() });
    });
    try {
      expect(first.aborted).toBe(true);
      await interrupt.answered({
        interrupted: false,
        ...(reason === "uncertain" && { error: "no reply" }),
      });
      interrupt.check();
      expect(interrupt.signal()).not.toBe(first);
      expect(interrupt.signal().aborted).toBe(true);
      expect(readyAtPublication).toBe(true);
    } finally {
      publish.mockRestore();
      await interrupt.disarm();
    }
  });
}

test("a retained session callback cannot overwrite the successor's resume target", async () => {
  const saved = Promise.withResolvers<TurnIo["session"]>();
  await run((io) => saved.resolve(io.session));
  await run((io) => io.session({ id: "current" }));
  const late = await saved.promise;
  const writes: Promise<void>[] = [];
  const save = store.saveSession;
  const spy = spyOn(store, "saveSession").mockImplementation((path, ref) => {
    const writing = save(path, ref);
    writes.push(writing);
    return writing;
  });
  try {
    late({ id: "stale" });
    // The old chain is already resolved. Join any write it admits on the next microtask.
    await Promise.resolve();
    await Promise.all(writes);
    expect(await store.readSession(dir)).toEqual({ id: "current" });
    expect(writes).toHaveLength(0);
  } finally {
    spy.mockRestore();
  }
});

test("a session write failure and a bell failure both reach the turn owner", async () => {
  const pointer = join(dir, "turns", ".inbox");
  const failed = new Error("session write failed");
  const spy = spyOn(store, "saveSession").mockRejectedValue(failed);
  try {
    const error: unknown = await run((io) => {
      io.session({ id: "first" });
      unlinkSync(pointer);
      mkdirSync(pointer);
    }).catch((cause: unknown) => cause);
    if (!(error instanceof AggregateError)) throw new Error("expected both cleanup failures");
    expect(error.errors).toContain(failed);
    expect(error.errors).toHaveLength(2);
    expect(String(error.errors.find((cause: unknown) => cause !== failed))).toMatch(
      /directory|EISDIR|EPERM/i,
    );
  } finally {
    spy.mockRestore();
    rmdirSync(pointer);
  }
});

test("the outcome reference is persisted after callback updates before exit", async () => {
  const job = await jobFor(() => undefined);
  await runTurn(job, async (_, io) => {
    io.session({ id: "first" });
    io.session({ id: "second" });
    return { status: "success", response: "ok", session_ref: { id: "last" } };
  });
  expect(await store.readSession(dir)).toEqual({ id: "last" });
});
