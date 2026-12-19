import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { now, writeJson } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { admitRunner, lockPath, processStart, takeGeneration } from "../src/core/process/lock.ts";
import { claimTurn, readResult } from "../src/core/thread-store/turns.ts";
import { refreshPointer, remotesDir, savePointer } from "../src/device/pointers.ts";
import { gone } from "../src/conformance/waits.ts";
import { armBunGate } from "./support/bun-gate.ts";
import { reached, startCall } from "./support/call-gate.ts";
import { quiet, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// The edges of the completion barrier: a generation superseded before its runner started touches
// nothing; a dead runner whose child still lives keeps the thread from idle until that child is
// ended; a device pointer is never written back once removed.

const T1 = TurnId("t0001");

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = connect({ env: testEnv(rig), home: rig.base });
});

afterEach(() => {
  rig.release();
  rig.dispose();
});

test("a runner admitted for a generation already superseded writes nothing in the thread", async () => {
  const dir = await rig.thread({ mode: "print" });
  await takeGeneration(dir, 1, { at: now(), launcher: process.pid });
  await takeGeneration(dir, 2, { at: now(), launcher: process.pid });
  const before = readdirSync(dir).sort();

  const admitted = await admitRunner(dir, 1, { at: now(), pid: process.pid });

  expect(admitted).toBe(false);
  expect(readdirSync(dir).sort()).toEqual(before);
});

test("a dead runner's live child keeps the thread from idle until a runner ends it", async () => {
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "cut off");
  await claimTurn(dir, T1);
  const dead = Bun.spawn(["true"]);
  await dead.exited;
  // A harness child leads its own process group, which is what a runner ends.
  const child = Bun.spawn(["sleep", "600"], { stdout: "ignore", stderr: "ignore", detached: true });
  const child_started_at = await processStart(child.pid);
  await writeJson(lockPath(dir, 1), {
    at: now(),
    pid: dead.pid,
    turn_id: T1,
    child_pid: child.pid,
    ...(child_started_at === undefined ? {} : { child_started_at }),
  });

  // The runner the observer starts is held before it runs a line: in that window the child lives
  // and no observation may answer idle. The observer is a process of its own, so the launcher
  // finds the gate's bun on its PATH.
  const gate = armBunGate(rig.base);
  const env = testEnv(rig);
  try {
    const first = await startCall(
      rig,
      "poll",
      { thread: basename(dir) },
      {
        ...env,
        PATH: gate.path(env["PATH"] ?? process.env["PATH"] ?? ""),
      },
    ).done;
    await reached(gate.reached);
    const again = await startCall(rig, "poll", { thread: basename(dir) }).done;

    expect({ first: first.code, again: again.code }).toEqual({ first: 0, again: 0 });
    expect(await gone(child.pid)).toBe(false);
    expect(first.out).not.toContain('"idle"');
    expect(again.out).not.toContain('"idle"');
  } finally {
    gate.open();
  }
  const kinds = await quiet(client, basename(dir));
  await child.exited;

  expect(kinds.at(-1)).toBe("idle");
  expect(child.signalCode).toBe("SIGKILL");
  expect((await readResult(dir, T1))?.status).toBe("lost");
}, 30_000);

test("a device pointer refreshed after the state folder was removed brings nothing back", async () => {
  const { stateDir } = client.settings;
  const pointer = {
    id: "01a21800-0000-7000-8000-0000000000b1",
    kind: "reach",
    reach: "ssh",
    device: "far-box",
    harness: "echo",
    name: "afar",
    idempotency_key: "k",
    state: "open",
    last_seen: null,
    thread: "01a21800-0000-7000-8000-0000000000c1",
  } as const;
  await savePointer(stateDir, pointer);
  rmSync(stateDir, { recursive: true, force: true });

  await refreshPointer(stateDir, pointer, { last_seen: now() });

  expect(existsSync(remotesDir(stateDir))).toBe(false);
});
