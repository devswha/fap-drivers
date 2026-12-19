import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "../sdk.ts";
import { eventsFile } from "../src/core/events.ts";
import { waitForFile } from "../src/core/files.ts";
import { TurnId } from "../src/core/ids.ts";
import { claimTurn, openTurn, readResult, turnFiles } from "../src/core/turns.ts";
import { ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import {
  connectRelay,
  DEVICE,
  FAKE_OMO,
  MODEL,
  named,
  PROMPT,
  RECORDED_ID,
} from "./support/omo-relay.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// Which answer an omo relay turn ends with when its runner died around the send, the session's
// transcript lags behind it, or a steer arrives while the answer is read.

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = connectRelay(rig);
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

const threadDir = (thread: string): string => join(rig.base, "state", "threads", thread);

const settled = async (): Promise<string> => {
  const created = ok(await client.device(DEVICE).thread_create({ harness: "omo", prompt: PROMPT }));
  await quiet(client, created.thread.thread);
  return created.thread.thread;
};

// A turn a dead runner claimed: `sent` holds the send's receipt in the turn's raw record.
const cutTurn = async (thread: string, sent: boolean) => {
  const dir = threadDir(thread);
  const request = await openTurn(dir, { message: "after", model: MODEL });
  await claimTurn(dir, request.turn_id);
  if (sent) {
    const send = Bun.spawn(
      [FAKE_OMO, "remote", "send", RECORDED_ID, "after", "--no-wait", "--json"],
      {
        env: testEnv(rig),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      },
    );
    const receipt = await new Response(send.stdout).text();
    writeFileSync(turnFiles(dir, request.turn_id).raw, receipt);
  }
  ok(await client.thread_send({ thread, message: "next" }));
  await quiet(client, thread);
  return readResult(dir, request.turn_id);
};

test("a new runner collects a sent turn of a dead one without sending it again", async () => {
  const thread = await settled();

  const recovered = await cutTurn(thread, true);

  expect(recovered).toMatchObject({ status: "success", response: "pong" });
  expect(named("send").filter((argv) => argv[3] === "after")).toHaveLength(1);
}, 60_000);

test("a turn a dead runner reserved but never confirmed sending ends lost, not resent", async () => {
  const thread = await settled();

  const recovered = await cutTurn(thread, false);

  expect(recovered?.status).toBe("lost");
  expect(named("send").filter((argv) => argv[3] === "after")).toEqual([]);
  expect(readFileSync(eventsFile(threadDir(thread)), "utf8")).toContain("delivery uncertain");
}, 60_000);

// The fake's switches are the fake CLI's own environment, never a handover to the device.
const withEnv = (extra: Readonly<Record<string, string>>): Harness => {
  for (const [name, value] of Object.entries(extra)) rig.set(name, value);
  return connectRelay(rig);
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
}, 60_000);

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
}, 60_000);
