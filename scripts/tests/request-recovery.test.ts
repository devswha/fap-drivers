import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "../sdk.ts";
import { ThreadId, TurnId } from "../src/core/primitives/ids.ts";
import { readLock } from "../src/core/process/lock.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { turnFiles } from "../src/core/thread-store/turns.ts";
import {
  clientFor,
  ok,
  quiet,
  quietAllWith,
  testEnv,
  WAIT_MS,
  waitForHeld,
} from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { endProcess } from "./support/rig-runners.ts";

// A turn a dead runner was cut off in and a new runner recovers can still ask: the request the
// recovering runner raises is listed by thread_read, answered by request_answer, and its answer
// is what the recovered turn ends with.

const DRIVER = join(import.meta.dir, "support", "recovering-driver.ts");

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = clientFor(rig);
  const drivers = testEnv(rig)["FAP_DRIVERS_PATH"] ?? "";
  writeFileSync(
    join(drivers, "recovering.ts"),
    `export { driverRecovering as driver } from ${JSON.stringify(DRIVER)};\n`,
  );
});

afterEach(async () => {
  try {
    await quietAllWith(client, AbortSignal.timeout(WAIT_MS));
  } finally {
    try {
      rig.dispose();
    } finally {
      rig.restoreEnv();
    }
  }
});

const pendingOf = async (thread: string, turn: string) => {
  for await (const event of client.events({ thread, vocabulary: 2, replay: true })) {
    if (event.kind !== "request") continue;
    const read = ok(await client.thread_read({ thread }));
    const found = read.requests.find((request) => request.turn_id === turn);
    if (found !== undefined) return found;
  }
  throw new Error(`the thread ended before turn ${turn} asked`);
};

test("a request raised in a recovered turn is listed, answered, and ends the turn", async () => {
  const created = ok(await client.thread_create({ harness: "recovering", prompt: "run" }));
  const { thread } = created.thread;
  const dir = threadPath(client.settings.stateDir, ThreadId(thread));
  const first = TurnId(created.prompt?.turn_id ?? "t0001");
  expect(await waitForHeld(turnFiles(dir, first).claim, turnFiles(dir, first).result, 45_000)).toBe(
    true,
  );
  const dead = (await readLock(dir))?.pid;
  if (dead === undefined) throw new Error("the turn has no runner");
  expect(endProcess(dead)).toBe(true);

  const sent = ok(
    await client.thread_send({ thread, message: "after the restart", delivery: "follow_up" }),
  );
  const follow = "turn_id" in sent ? sent.turn_id : undefined;
  if (follow === undefined) throw new Error("the follow-up was not queued as a turn");
  const asked = await pendingOf(thread, first);
  const answered = await client.request_answer({
    thread,
    request_id: asked.request_id,
    option_id: "go",
  });
  expect(ok(answered)).toMatchObject({ request_id: asked.request_id, outcome: "answered" });

  let response: unknown;
  for await (const event of client.events({ thread, replay: true })) {
    if (event.kind !== "turn_ended" || event.turn_id !== first) continue;
    response = event["response"];
    break;
  }
  expect(response).toBe("go");
  // The follow-up runs until it is interrupted, and an interrupt reaches only a running turn: one
  // sent while the follow-up is still queued is a no-op, and the follow-up then never ends (sisyphuslabs/omo-harness-skill#208).
  for await (const event of client.events({ thread, replay: true })) {
    if (event.kind === "turn_started" && event.turn_id === follow) break;
  }
  expect(ok(await client.thread_interrupt({ thread }))).toMatchObject({
    turn_id: follow,
    interrupted: true,
  });
  await quiet(client, thread);
}, 60_000);
