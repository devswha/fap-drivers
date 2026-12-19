import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";

// An interrupt is answered by the runner only once it sees the interrupt file, so the caller's
// watch must exist before that file does: an answer written at once is then seen at once, never
// after the slow rescan. Whether the interrupt file existed is recorded the moment each watch of
// the thread folder is made: those are the caller's, never the test's own wait for the file, which
// watches the turn's folder alone. The mock is installed before anything that loads the watch
// helper is imported.

const tail = await import("../src/core/disk/tail.ts");
const realWatch = tail.watchPaths;
const seen: boolean[] = [];
let interruptFile = "";
let threadFolder = "";
await mock.module("../src/core/disk/tail.ts", () => ({
  ...tail,
  watchPaths: (...args: Parameters<typeof realWatch>) => {
    const [paths] = args;
    if (interruptFile !== "" && paths.includes(threadFolder)) seen.push(existsSync(interruptFile));
    return realWatch(...args);
  },
}));
const { connect } = await import("../sdk.ts");
const { now, waitForFile, writeJson } = await import("../src/core/disk/files.ts");
const { TurnId } = await import("../src/core/primitives/ids.ts");
const { lockPath, processStart } = await import("../src/core/process/lock.ts");
const { interruptThread } = await import("../src/core/calls/stop.ts");
const { claimTurn, turnFiles } = await import("../src/core/thread-store/turns.ts");
const { testEnv, WAIT_MS } = await import("./support/client.ts");
const { makeRig } = await import("./support/rig.ts");

let rig: ReturnType<typeof makeRig>;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

test("an interrupt's caller is watching before it writes the interrupt", async () => {
  const T1 = TurnId("t0001");
  const client = connect({ env: testEnv(rig), home: rig.base });
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "a");
  await claimTurn(dir, T1);
  const started_at = await processStart(process.pid);
  await writeJson(lockPath(dir, 1), { at: now(), pid: process.pid, started_at, turn_id: T1 });
  const files = turnFiles(dir, T1);
  threadFolder = dir;
  interruptFile = files.interrupt;

  const stopping = interruptThread(client.settings, { thread: basename(dir) }).catch(
    () => undefined,
  );
  expect(await waitForFile(files.interrupt, WAIT_MS)).toBe(true);
  await writeJson(files.interrupt_answer, { interrupted: false, error: "declined" });
  await stopping;

  expect(seen.length).toBeGreaterThan(0);
  expect(seen[0]).toBe(false);
}, 30_000);
