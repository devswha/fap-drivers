import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { systemChecks } from "../src/core/checks/check-exec.ts";
import { bellSocket } from "../src/core/thread-store/inbox-bell.ts";
import { readRecord } from "../src/core/thread-store/store.ts";
import { openTurn } from "../src/core/thread-store/turns.ts";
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

const run = async (step: (io: TurnIo) => void): Promise<void> => {
  const record = await readRecord(dir);
  if (!record) throw new Error("missing thread");
  const job: TurnJob = {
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
  await runTurn(job);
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
