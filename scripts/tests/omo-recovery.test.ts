import { afterEach, beforeEach, expect, test } from "bun:test";
import { dirname } from "node:path";
import type { Harness } from "../sdk.ts";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import { signalProcess } from "../src/core/process/group-ending.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { readLock } from "../src/core/process/lock.ts";
import { appendStep, readSteps } from "../src/core/turn-runner/steps.ts";
import { claimTurn, openTurn, readResult, turnFiles } from "../src/core/thread-store/turns.ts";
import { ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import {
  connectOmo,
  delivered,
  DEVICE,
  FAKE,
  MODEL,
  named,
  ON_DEVICE,
  PROMPT,
  threadDirOf,
} from "./support/omo-rig.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A runner that dies inside a turn, and the runner that takes the thread over after it. The dead
// runner's own record of its steps (steps.ndjson) tells the new one what reached the session.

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

const settled = async (): Promise<string> => {
  const { thread } = ok(
    await client.device(DEVICE).thread_create({ harness: "omo", prompt: PROMPT }),
  ).thread;
  await quiet(client, thread);
  return thread;
};

// Kills the runner while its first send is parked at `cut` (`after`: the relay took it; `before`:
// it never saw it), then lets a new runner take the thread over.
const killMidSend = async (thread: string): Promise<void> => {
  const record = process.env[KIT_ENV.record] ?? "";
  expect(await waitForFile(`${dirname(record)}/fake-relay-cut.held`, WAIT_MS)).toBe(true);
  const lock = await readLock(threadDir(thread));
  expect(lock?.pid).toBeDefined();
  signalProcess(lock?.pid ?? 0, "SIGKILL");
  ok(await client.thread_send({ thread, message: "next" }));
  await quiet(client, thread);
};

const sendAnswers = async (thread: string, turn: string): Promise<unknown[]> =>
  (await readSteps(turnFiles(threadDir(thread), TurnId(turn)).steps)).flatMap((step) =>
    step.phase === "answer" && step.step === "send" ? [step.answer] : [],
  );

// At the shipped omo nothing tells a cut send's own item from an earlier one (a read item's seq is
// its place in one answer, and it has no id), and nothing makes a repeat safe: whether the relay
// took it (`after`) or not (`before`), the next runner ends it lost, records delivery_unknown and
// never sends it again. The gated recoveries are judged in relay-recover.test.ts.
for (const { cut, times } of [
  { cut: "after", times: 1 },
  { cut: "before", times: 0 },
] as const) {
  test(`a send cut ${cut} its delivery ends lost and is never sent again`, async () => {
    rig.set("FAKE_RELAY_CUT", cut);
    client = connectOmo(rig);
    const { thread } = ok(
      await client.device(DEVICE).thread_create({ harness: "omo", prompt: PROMPT }),
    ).thread;

    await killMidSend(thread);

    expect(await readResult(threadDir(thread), TurnId("t0001"))).toMatchObject({ status: "lost" });
    expect((await sendAnswers(thread, "t0001")).at(-1)).toMatchObject({
      kind: "error",
      error: { code: "delivery_unknown" },
    });
    expect(delivered(PROMPT)).toBe(times);
    expect(await readResult(threadDir(thread), TurnId("t0002"))).toMatchObject({
      status: "success",
    });
  });
}

test("a cut send whose text an earlier turn already delivered is not taken for delivered", async () => {
  const thread = await settled();
  rig.set("FAKE_RELAY_CUT", "before");
  client = connectOmo(rig);
  ok(await client.thread_send({ thread, message: PROMPT }));

  await killMidSend(thread);

  expect(await readResult(threadDir(thread), TurnId("t0002"))).toMatchObject({ status: "lost" });
  expect((await sendAnswers(thread, "t0002")).at(-1)).toMatchObject({
    kind: "error",
    error: { code: "delivery_unknown" },
  });
  expect(delivered(PROMPT)).toBe(1);
});

// A turn a dead runner claimed: `sent` delivers its message (through the fake CLI, a process of
// its own) and records the send step, key and answer, as the runner does (relay-record.ts).
const cutTurn = async (thread: string, sent: boolean) => {
  const dir = threadDir(thread);
  const request = await openTurn(dir, { message: "after", model: MODEL });
  await claimTurn(dir, request.turn_id);
  if (sent) {
    const key = `fap-drivers/${thread}/${request.turn_id}/send`;
    const steps = turnFiles(dir, request.turn_id).steps;
    // The baseline the runner records before a send: no user item carries this text yet.
    await appendStep(steps, { phase: "intent", step: "send", key, matches: 0, source: "live" });
    const send = Bun.spawn([FAKE, "remote", "send", ON_DEVICE, "after", "--no-wait", "--json"], {
      env: testEnv(rig),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const json: unknown = JSON.parse(await new Response(send.stdout).text());
    await appendStep(steps, { phase: "answer", step: "send", key, answer: { kind: "ok", json } });
  }
  ok(await client.thread_send({ thread, message: "next" }));
  await quiet(client, thread);
  return readResult(dir, request.turn_id);
};

test("a new runner collects a sent turn of a dead one without sending it again", async () => {
  const thread = await settled();

  const recovered = await cutTurn(thread, true);

  expect(recovered).toMatchObject({ status: "success", response: "pong" });
  expect(named("send").filter((args) => args["text"] === "after")).toEqual([]);
  expect(delivered("after")).toBe(1);
});

test("a turn a dead runner claimed before recording any send ends lost and sends nothing", async () => {
  const thread = await settled();

  const recovered = await cutTurn(thread, false);

  expect(recovered?.status).toBe("lost");
  expect(named("send").filter((args) => args["text"] === "after")).toEqual([]);
});
