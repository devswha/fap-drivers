import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  controlsDir,
  openControls,
  postControl,
  type Control,
} from "../src/core/requests/controls.ts";
import { readJson, waitForFile, writeJson } from "../src/core/disk/files.ts";
import { bellSocket, ringBell } from "../src/core/thread-store/inbox-bell.ts";
import { TurnId } from "../src/core/primitives/ids.ts";

// core/requests/controls.ts (plan seam S2): a caller's process writes a control under the running turn's
// folder and rings the bell; the runner settles each control once, and the caller waits a bounded
// time for that settlement. A control nobody settled is settled by whoever gives up first.

const TURN = TurnId("t0001");
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omo-controls-"));
  mkdirSync(join(dir, "turns", TURN), { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const answer = {
  kind: "answer",
  request_id: "r1",
  option_id: "yes",
  by: { actor: "user" },
} as const;

test("a posted control reaches the open turn, which settles it once; the caller reads that settlement", async () => {
  const controls = openControls({ threadDir: dir, turn: TURN });
  const iterator = controls.items[Symbol.asyncIterator]();
  const posting = postControl(dir, TURN, answer, { wait_ms: 10_000 });
  const taken = await iterator.next();
  const control: Control | undefined = taken.done === true ? undefined : taken.value;
  expect(control).toMatchObject(answer);
  expect(await control?.settle({ ok: true, result: { outcome: "answered" } })).toBe(true);
  expect(await control?.settle({ ok: false, code: "not_found", message: "late" })).toBe(false);
  expect(await posting).toEqual({ ok: true, result: { outcome: "answered" } });
  await controls.close();
});

test("the open turn hangs a bell of its own beside the steer inbox's, and takes it down at close", async () => {
  const controls = openControls({ threadDir: dir, turn: TURN });
  expect(bellSocket(dir, "controls")).toBeDefined();
  expect(bellSocket(dir)).toBeUndefined();
  await controls.close();
  expect(bellSocket(dir, "controls")).toBeUndefined();
});

test("closing the turn settles every control it never settled as approval_unavailable", async () => {
  const controls = openControls({ threadDir: dir, turn: TURN });
  const posting = postControl(dir, TURN, answer, { wait_ms: 10_000 });
  const iterator = controls.items[Symbol.asyncIterator]();
  await iterator.next();
  await controls.close();
  expect(await posting).toEqual({
    ok: false,
    code: "approval_unavailable",
    message: "The turn ended before it took the answer.",
  });
  expect(await iterator.next()).toEqual({ done: true, value: undefined });
});

test("a control nobody takes in time is settled by its caller, and a late runner cannot settle it", async () => {
  const settlement = await postControl(dir, TURN, answer, { wait_ms: 1 });
  expect(settlement).toEqual({
    ok: false,
    code: "approval_unavailable",
    message: "No runner took the answer in time: the turn is not answering.",
  });
  const controls = openControls({ threadDir: dir, turn: TURN });
  const iterator = controls.items[Symbol.asyncIterator]();
  const closing = controls.close();
  expect(await iterator.next()).toEqual({ done: true, value: undefined });
  await closing;
  const names = readdirSync(controlsDir(dir, TURN));
  expect(names.filter((name) => name.endsWith(".settled.json"))).toHaveLength(1);
});

test("a control for another turn is never offered to this one", async () => {
  const other = TurnId("t0002");
  mkdirSync(join(dir, "turns", other), { recursive: true });
  const settlement = postControl(dir, other, answer, { wait_ms: 1 });
  const controls = openControls({ threadDir: dir, turn: TURN });
  await settlement;
  await controls.close();
  expect(readdirSync(controlsDir(dir, TURN))).toEqual([]);
  expect(existsSync(controlsDir(dir, other))).toBe(true);
});

test("a buffered control is never offered after close has refused it", async () => {
  const folder = controlsDir(dir, TURN);
  let buffered: string;
  mkdirSync(folder);
  for (const id of ["one", "two"]) await writeJson(join(folder, `${id}.json`), answer);
  const controls = openControls({ threadDir: dir, turn: TURN });
  const iterator = controls.items[Symbol.asyncIterator]();
  try {
    const first = await iterator.next();
    if (first.done) throw new Error("missing first control");
    buffered = first.value.id === "one" ? "two" : "one";
    await first.value.settle({ ok: true });
    // A malformed control posted after the first read is settled on a later scan.
    // That scan cannot begin until both controls from the first listing were queued.
    await writeJson(join(folder, "barrier.json"), {});
    await ringBell(dir, "controls");
    expect(await waitForFile(join(folder, "barrier.settled.json"), 10_000)).toBe(true);
  } finally {
    await controls.close();
  }
  expect(await readJson(join(folder, `${buffered}.settled.json`))).toMatchObject({
    ok: false,
    code: "approval_unavailable",
  });
  expect(await iterator.next()).toEqual({ done: true, value: undefined });
});

test("a failed bell removal still wakes the reader and refuses the outstanding answer", async () => {
  const folder = controlsDir(dir, TURN);
  mkdirSync(folder);
  await writeJson(join(folder, "pending.json"), answer);
  const controls = openControls({ threadDir: dir, turn: TURN });
  const iterator = controls.items[Symbol.asyncIterator]();
  const first = await iterator.next();
  const waiting = iterator.next();
  const bell = join(dir, "turns", ".controls");
  rmSync(bell);
  mkdirSync(bell);
  const failure: unknown = await controls.close().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(Error);
  expect(first.done).not.toBe(true);
  expect(await readJson(join(folder, "pending.settled.json"))).toMatchObject({
    ok: false,
    code: "approval_unavailable",
  });
  expect(await waiting).toEqual({ done: true, value: undefined });
});

test("close reports both oversized settlement names and still settles their sibling", async () => {
  const folder = controlsDir(dir, TURN);
  mkdirSync(folder);
  for (const id of ["a".repeat(245), "b".repeat(245), "other"])
    writeFileSync(join(folder, `${id}.json`), JSON.stringify(answer));
  const controls = openControls({ threadDir: dir, turn: TURN });
  const failure: unknown = await controls.close().catch((error: unknown) => error);
  if (!(failure instanceof AggregateError)) throw new Error("expected both settlement failures");
  expect(failure.errors).toHaveLength(2);
  expect(await readJson(join(folder, "other.settled.json"))).toMatchObject({
    code: "approval_unavailable",
  });
});
