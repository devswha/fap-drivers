import { expect, test } from "bun:test";
import { basename, join } from "node:path";
import { chmodSync, writeFileSync } from "node:fs";
import { watchPaths } from "../src/core/disk/tail.ts";
import { connect } from "../sdk.ts";
import { claimLock, readLock, recordSpawn, takeGeneration } from "../src/core/process/lock.ts";
import { gateCall, reached, startCall } from "./support/call-gate.ts";
import { snapshot, beforeRelease } from "./support/snapshot.ts";
import { exitedPid } from "./support/exit-witness.ts";
import { quiet, testEnv } from "./support/client.ts";
import { noProcfs } from "./support/ps-gate.ts";
import { makeRig } from "./support/rig.ts";
test("an expired newest terminal reservation cannot publish after idle", async () => {
  const rig = makeRig({ detect: true });
  const dir = await rig.thread({ mode: "print" });
  try {
    await takeGeneration(dir, 1, { at: new Date(0).toISOString(), launcher: process.pid });
    await recordSpawn(dir, 1);
    const late = await gateCall(
      rig,
      "fsp:readdir",
      "runner",
      { thread: dir, generation: 1 },
      { PAUSE_AFTER: "1", PAUSE_MATCH: dir },
    );
    const client = connect({ env: testEnv(rig), home: rig.base });
    expect((await quiet(client, basename(dir))).at(-1)).toBe("idle");
    const before = beforeRelease(dir);
    const done = await late.release();
    expect(done.code, done.err).toBe(0);
    expect(snapshot(dir)).toEqual(before);
  } finally {
    rig.dispose();
  }
}, 30_000);
test("a superseded seat contender leaves no transient draft after idle", async () => {
  const rig = makeRig({ detect: true });
  const dir = await rig.thread({ mode: "print" });
  const client = connect({ env: testEnv(rig), home: rig.base });
  try {
    await takeGeneration(dir, 1, { at: new Date(0).toISOString() });
    await recordSpawn(dir, 1);
    const late = await gateCall(
      rig,
      "fsp:readdir",
      "runner",
      { thread: dir, generation: 1 },
      { PAUSE_AFTER: "1", PAUSE_MATCH: dir },
    );
    expect(
      (await claimLock(dir, { at: new Date().toISOString(), launcher: process.pid })).kind,
    ).toBe("won");
    expect((await startCall(rig, "runner", { thread: dir, generation: 2 }).done).code).toBe(0);
    expect((await quiet(client, basename(dir))).at(-1)).toBe("idle");
    const before = beforeRelease(dir);
    expect((await late.release()).code).toBe(0);
    expect(snapshot(dir)).toEqual(before);
  } finally {
    rig.dispose();
  }
}, 30_000);
test("an orphan with unverifiable identity cannot append output after idle", async () => {
  const rig = makeRig({ detect: true });
  rig.hold();
  const dir = await rig.thread({ mode: "print" });
  const env = { ...testEnv(rig), ...noProcfs(rig.base) };
  const client = connect({ env, home: rig.base });
  try {
    await rig.queue(dir, "orphan");
    await takeGeneration(dir, 1, { at: new Date().toISOString(), launcher: process.pid });
    const ps = join(rig.base, "stand-ins", "ps");
    writeFileSync(
      ps,
      '#!/bin/sh\nif [ "$1" = "-o" ] && [ "$2" = "stat=,lstart=" ] && [ "$4" != "$PPID" ]; then exit 1; fi\nexec /bin/ps "$@"\n',
    );
    chmodSync(ps, 0o755);
    const runner = startCall(rig, "runner", { thread: dir, generation: 1 }, env);
    await reached(rig.held);
    const child = rig.fake().find((f) => f.kind === "launch");
    if (!child) throw new Error("no child");
    const changes = watchPaths([dir]);
    try {
      while ((await readLock(dir))?.child_pid !== child.pid) await changes.next();
    } finally {
      changes.close();
    }
    runner.proc.kill("SIGKILL");
    await runner.done;
    expect((await readLock(dir))?.child_started_at).toBeUndefined();
    // A fenced orphan may remain alive: its old descriptors must not reach these files.
    expect((await quiet(client, basename(dir))).at(-1)).toBe("idle");
    const before = beforeRelease(dir);
    rig.release();
    await exitedPid(child.pid);
    expect(snapshot(dir)).toEqual(before);
  } finally {
    rig.release();
    rig.dispose();
  }
}, 30_000);
