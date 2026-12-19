import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { turnFiles } from "../src/core/thread-store/turns.ts";
import { ok, quiet, quietAll, WAIT_MS } from "./support/client.ts";
import { connectOmo, DEVICE, FAKE, omoEnv, threadDirOf } from "./support/omo-rig.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// What the omo driver reads as a turn's answer: only what follows this turn's own message in the
// session's transcript, while deliveries queue and steers arrive.

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = connectOmo(rig);
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

const threadDir = (thread: string): string => threadDirOf(rig, thread);

// The fake's switches are the fake CLI's own environment, never a handover to the device.
const withEnv = (extra: Readonly<Record<string, string>>): Harness => {
  for (const [name, value] of Object.entries(extra)) rig.set(name, value);
  const other = connect({
    env: omoEnv(rig),
    home: rig.base,
    bins: { omo: FAKE },
  });
  return other;
};

test("an idle session whose transcript does not show this turn's message yet is not answered with the turn before", async () => {
  const first = withEnv({ FAKE_RELAY_ECHO: "1" });
  const { thread } = ok(
    await first.device(DEVICE).thread_create({ harness: "omo", prompt: "a" }),
  ).thread;
  await quiet(first, thread);
  const lagging = withEnv({ FAKE_RELAY_ECHO: "1", FAKE_RELAY_LAG: "2" });

  ok(await lagging.thread_send({ thread, message: "b" }));
  await quiet(lagging, thread);
  const read = ok(await lagging.thread_read({ thread }));
  await quietAll(lagging);
  await quietAll(first);

  expect(read.turn).toMatchObject({ turn_id: "t0002", status: "success", response: "echo: b" });
});

test("a turn that repeats an earlier turn's text is answered with its own reply, not the earlier one", async () => {
  const plain = withEnv({});
  const { thread } = ok(
    await plain.device(DEVICE).thread_create({ harness: "omo", prompt: "a" }),
  ).thread;
  await quiet(plain, thread);
  const lagging = withEnv({ FAKE_RELAY_ECHO: "1", FAKE_RELAY_LAG: "2" });

  ok(await lagging.thread_send({ thread, message: "a" }));
  await quiet(lagging, thread);
  const first = ok(await plain.thread_read({ thread }));
  await quietAll(lagging);
  await quietAll(plain);

  expect(first.turn).toMatchObject({ turn_id: "t0002", status: "success", response: "echo: a" });
});

test("a turn longer than omo's read window ends in a window-limit error, never an earlier answer", async () => {
  // The fake's window is two items, so this turn's own message falls below the window floor.
  const narrow = withEnv({ FAKE_RELAY_ECHO: "1", FAKE_RELAY_WINDOW: "2" });
  const { thread } = ok(
    await narrow.device(DEVICE).thread_create({ harness: "omo", prompt: "once" }),
  ).thread;
  await quiet(narrow, thread);

  const read = ok(await narrow.thread_read({ thread }));
  await quietAll(narrow);

  expect(read.turn).toMatchObject({ turn_id: "t0001", status: "error" });
  expect(read.turn?.error).toContain("read window");
});

test("a repeated text whose own message a short read window never shows gets its own reply", async () => {
  const plain = withEnv({});
  const { thread } = ok(
    await plain.device(DEVICE).thread_create({ harness: "omo", prompt: "a" }),
  ).thread;
  await quiet(plain, thread);
  const short = withEnv({ FAKE_RELAY_ECHO: "1", FAKE_RELAY_LAG: "2", FAKE_RELAY_TAIL: "2" });

  ok(await short.thread_send({ thread, message: "a" }));
  await quiet(short, thread);
  const read = ok(await short.thread_read({ thread }));
  await quietAll(short);
  await quietAll(plain);

  expect(read.turn).toMatchObject({ turn_id: "t0002", status: "success", response: "echo: a" });
});

test("a steer that arrives while the turn reads its answer runs as the next turn, not as a lost steer", async () => {
  const release = join(rig.base, "read-release");
  const holding = withEnv({ FAKE_RELAY_ECHO: "1", FAKE_RELAY_HOLD_READ: release });
  const { thread } = ok(
    await holding.device(DEVICE).thread_create({ harness: "omo", prompt: "a" }),
  ).thread;
  expect(await waitForFile(`${release}.held`, WAIT_MS)).toBe(true);

  const steer = holding.thread_send({ thread, message: "also b", delivery: "steer" });
  // The steer is offered while the read is held: the runner either takes it (a steer state) or
  // turns it into the next turn (a request) before the read is let go.
  const slot = turnFiles(threadDir(thread), TurnId("t0002"));
  expect(await waitForFile(slot.dir, WAIT_MS)).toBe(true);
  const answered = await Promise.race([
    waitForFile(slot.steer_state, WAIT_MS),
    waitForFile(slot.request, WAIT_MS),
  ]);
  expect(answered).toBe(true);
  writeFileSync(release, "");
  const sent = ok(await steer);
  await quiet(holding, thread);
  const read = ok(await holding.thread_read({ thread }));
  await quietAll(holding);

  expect(sent).toMatchObject({ delivery: "follow_up" });
  expect(read.turn).toMatchObject({
    turn_id: "t0002",
    status: "success",
    response: "echo: also b",
  });
});
