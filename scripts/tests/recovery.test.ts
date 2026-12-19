import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { eventsFile } from "../src/core/events.ts";
import { now, writeJson } from "../src/core/files.ts";
import { TurnId } from "../src/core/ids.ts";
import { isAlive, lockPath, processStart, systemLiveness } from "../src/core/lock.ts";
import { endOrphan } from "../src/core/recover.ts";
import { runThread } from "../src/core/runner.ts";
import { claimTurn, finishTurn, readResult, turnFiles } from "../src/core/turns.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const T1 = TurnId("t0001");

let rig: Rig;

beforeEach(() => {
  rig = makeRig();
});

afterEach(() => {
  rig.dispose();
});

// Stands in for the harness a dead runner left running, in a group of its own as a harness is.
const orphan = () =>
  Bun.spawn(["sleep", "600"], {
    env: { PATH: process.env["PATH"] ?? "/bin:/usr/bin" },
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });

const FINISHED = [
  '{"type":"session","id":"s1"}',
  '{"type":"text","text":"echo: a"}',
  '{"type":"done"}',
];
const CUT = ['{"type":"session","id":"s1"}', '{"type":"text","text":"echo: a"}'];

test.each([
  ["the raw file holds the last frame", FINISHED, false, "success", "echo: a"],
  ["the raw file has no last frame", CUT, false, "lost", ""],
  ["the harness was still running", FINISHED, true, "lost", ""],
] as const)(
  "a print turn whose runner died: %s",
  async (_case, frames, harnessAlive, status, answer) => {
    const dir = await rig.thread({ mode: "print" });
    await rig.queue(dir, "a");
    await claimTurn(dir, T1);
    writeFileSync(turnFiles(dir, T1).raw, `${frames.join("\n")}\n`);
    const harness = harnessAlive ? orphan() : undefined;
    const child =
      harness === undefined
        ? {}
        : { child_pid: harness.pid, child_started_at: await processStart(harness.pid) };
    await writeJson(lockPath(dir, 1), { at: now(), released_at: now(), turn_id: T1, ...child });

    await runThread(dir);
    await harness?.exited;

    expect(await readResult(dir, T1)).toMatchObject({ status, response: answer });
    expect(rig.fake().filter((line) => line.kind === "launch")).toHaveLength(0);
  },
);

test("a runner that refuses the thread still ends its dead predecessor's harness and writes the cut turn lost", async () => {
  const dir = await rig.thread({ mode: "rpc" });
  await rig.queue(dir, "a");
  await claimTurn(dir, T1);
  const harness = orphan();
  const child = { child_pid: harness.pid, child_started_at: await processStart(harness.pid) };
  await writeJson(lockPath(dir, 1), { at: now(), released_at: now(), turn_id: T1, ...child });
  appendFileSync(join(rig.base, "echo-rpc.ts"), "// changed since the thread was created\n");

  await runThread(dir);
  // Ends the harness if the runner left it, so what ended it tells the two apart.
  harness.kill("SIGTERM");
  await harness.exited;

  const written = await readResult(dir, T1);
  expect([harness.signalCode, written?.status]).toEqual(["SIGKILL", "lost"]);
});

test("a dead runner's harness whose start time cannot be read counts as running and is left alone", async () => {
  const dir = await rig.thread({ mode: "print" });
  const harness = orphan();
  const child_started_at = await processStart(harness.pid);
  const lock = { at: now(), released_at: now(), child_pid: harness.pid, child_started_at };
  await writeJson(lockPath(dir, 1), lock);
  const blind = { ...systemLiveness, startedAt: () => Promise.resolve(undefined) };

  const running = await endOrphan(dir, 2, blind);
  const spared = isAlive(harness.pid);
  harness.kill("SIGKILL");
  await harness.exited;

  expect([running, spared]).toEqual([true, true]);
});

test("a harness left two runners back is ended by the runner that starts now", async () => {
  const dir = await rig.thread({ mode: "print" });
  const harness = orphan();
  const child = { child_pid: harness.pid, child_started_at: await processStart(harness.pid) };
  await writeJson(lockPath(dir, 1), { at: now(), released_at: now(), ...child });
  // The runner in between died right after taking the lock, so it recorded no child.
  await writeJson(lockPath(dir, 2), { at: now(), released_at: now() });

  const running = await endOrphan(dir, 3);
  // Ends the harness if the lookup left it, so what ended it tells the two apart.
  harness.kill("SIGTERM");
  await harness.exited;

  expect([running, harness.signalCode]).toEqual([true, "SIGKILL"]);
});

test("a result written without its ending event gets that event once, however often a runner starts", async () => {
  const dir = await rig.thread({ mode: "print" });
  await rig.queue(dir, "a");
  await claimTurn(dir, T1);
  await finishTurn(dir, { turn_id: T1, status: "lost", response: "", ended_at: now() });

  await runThread(dir);
  await runThread(dir);

  const log = existsSync(eventsFile(dir)) ? readFileSync(eventsFile(dir), "utf8") : "";
  const ended = log.split("\n").filter((line) => line.includes('"turn_ended"'));
  expect(ended.map((line): unknown => JSON.parse(line))).toEqual([
    expect.objectContaining({ turn_id: "t0001", status: "lost" }),
  ]);
});
