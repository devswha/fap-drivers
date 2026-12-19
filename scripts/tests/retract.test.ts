import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Harness } from "../sdk.ts";
import { eventsFile } from "../src/core/events/events.ts";
import { waitForFile } from "../src/core/disk/files.ts";
import { ThreadId, TurnId } from "../src/core/primitives/ids.ts";
import { withdrawTurn } from "../src/core/calls/retract.ts";
import { threadPath } from "../src/core/thread-store/store.ts";
import { claimTurn, openTurn, readResult } from "../src/core/thread-store/turns.ts";
import { clientFor, ok, quiet, quietAll, testEnv, WAIT_MS } from "./support/client.ts";
import { makeReach } from "./support/reach.ts";
import { makeRig, type Rig } from "./support/rig.ts";

const CLI = join(import.meta.dir, "..", "cli.ts");
const FIRST = TurnId("t0001");
const SECOND = TurnId("t0002");

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  rig.hold();
  client = clientFor(rig);
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

// A thread whose first turn is held running, with `message` queued behind it as the second turn.
const queuedBehindHeld = async (message: string): Promise<string> => {
  const created = await client.thread_create({ harness: "echo", prompt: "the held first turn" });
  const { thread } = ok(created).thread;
  expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
  const sent = ok(await client.thread_send({ thread, message, delivery: "follow_up" }));
  expect(sent).toMatchObject({ turn_id: SECOND, delivery: "follow_up" });
  return thread;
};

const dirOf = (thread: string): string => threadPath(client.settings.stateDir, ThreadId(thread));

test("a retracted queued turn is canceled and never runs; the running and ended turns are too late", async () => {
  const thread = await queuedBehindHeld("the wrong correction");

  const retracted = await client.thread_retract({ thread, turn_id: SECOND });
  const running = await client.thread_retract({ thread, turn_id: FIRST });
  rig.release();
  await quiet(client, thread);
  const ended = await client.thread_retract({ thread, turn_id: FIRST });
  const repeated = await client.thread_retract({ thread, turn_id: SECOND });

  expect(Object.keys(retracted).sort()).toEqual([
    "kind",
    "reason",
    "retracted",
    "status",
    "thread",
    "turn_id",
  ]);
  expect(retracted).toMatchObject({
    kind: "ok",
    thread,
    turn_id: SECOND,
    retracted: true,
    reason: "retracted",
    status: "canceled",
  });
  expect(running).toMatchObject({ kind: "ok", retracted: false, reason: "too_late" });
  expect(running).toMatchObject({ status: "running" });
  expect(ended).toMatchObject({ retracted: false, reason: "too_late", status: "success" });
  expect(repeated).toMatchObject({ retracted: false, reason: "too_late", status: "canceled" });
  expect((await readResult(dirOf(thread), SECOND))?.status).toBe("canceled");
  const harnessSaw = JSON.stringify(rig.fake());
  expect(harnessSaw).toContain("the held first turn");
  expect(harnessSaw).not.toContain("the wrong correction");
});

test("a keyed retract repeated answers the first answer, and the key with other arguments is refused", async () => {
  const thread = await queuedBehindHeld("withdrawn");
  const keyed = { thread, turn_id: SECOND, idempotency_key: "retract-1" };

  const first = await client.thread_retract(keyed);
  const again = await client.thread_retract(keyed);
  const other = await client.thread_retract({ ...keyed, turn_id: FIRST });

  expect(first).toMatchObject({ kind: "ok", retracted: true, status: "canceled" });
  expect(again).toEqual(first);
  expect(other).toMatchObject({ kind: "error", error: { code: "idempotency_conflict" } });
});

test("a turn the thread does not have is not found, and nothing changes", async () => {
  const thread = await queuedBehindHeld("kept");

  const unknown = await client.thread_retract({ thread, turn_id: "t0009" });
  const malformed = await client.thread_retract({ thread, turn_id: "second" });

  for (const answer of [unknown, malformed])
    expect(answer).toMatchObject({
      kind: "error",
      error: { code: "not_found", details: { reason: "no_turn" } },
    });
  rig.release();
  await quiet(client, thread);
  expect((await readResult(dirOf(thread), SECOND))?.status).toBe("success");
});

test("cli.ts thread retract withdraws a queued turn and prints the answer", async () => {
  const thread = await queuedBehindHeld("from the shell");
  const child = Bun.spawn(
    [process.execPath, CLI, "thread", "retract", "--thread", thread, "--turn-id", SECOND],
    { env: testEnv(rig), stdout: "pipe", stderr: "pipe" },
  );
  const missing = Bun.spawn(
    [process.execPath, CLI, "thread", "retract", "--thread", thread, "--turn-id", "t0042"],
    { env: testEnv(rig), stdout: "pipe", stderr: "pipe" },
  );

  const [stdout, code, refusal, refused] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
    new Response(missing.stderr).text(),
    missing.exited,
  ]);

  expect([code, refused]).toEqual([0, 1]);
  expect(JSON.parse(stdout)).toMatchObject({ retracted: true, turn_id: SECOND });
  expect(refusal).toContain("not_found");
});

test("a retract on another machine's thread is forwarded and withdraws the turn there", async () => {
  const reach = makeReach(rig, "hc");
  const near = reach.client();
  try {
    const made = ok(await near.device("far-box").thread_create({ harness: "echo", prompt: "a" }));
    const { thread } = made.thread;
    expect(await waitForFile(rig.held, WAIT_MS)).toBe(true);
    ok(await near.thread_send({ thread, message: "far correction", delivery: "follow_up" }));

    const retracted = await near.thread_retract({ thread, turn_id: SECOND });

    expect(retracted).toMatchObject({
      kind: "ok",
      device: "far-box",
      turn_id: SECOND,
      retracted: true,
      status: "canceled",
    });
  } finally {
    rig.release();
    await quietAll(reach.there);
  }
});

test("an omo thread reached through the relay is refused before anything is asked", async () => {
  const reach = makeReach(rig, "hc");
  const device = "00000000000040008000000000000002";
  const asked = join(rig.base, "asked");
  // An omo before its SDKs (its version is the roster's only local probe): the roster reads its
  // devices, and anything else asked of the relay is recorded.
  const PATH = reach.program(
    "omo",
    `if [ "$1" = --version ]; then echo 5.1.0; elif [ "$1 $2" = 'remote devices' ]; then echo '[{"id":"${device}","name":"station","online":true}]'; else echo "$*" >> '${asked}'; exit 1; fi`,
  );
  const target = `${device}/01a21400-0000-7000-8000-0000000000a1`;

  const refused = await reach.client({ PATH }).thread_retract({ thread: target, turn_id: SECOND });

  expect(refused).toMatchObject({
    kind: "error",
    error: { code: "unsupported", details: { reason: "retract_unsupported" } },
  });
  expect(await Bun.file(asked).exists()).toBe(false);
});

// The runner and a retract both take a queued turn by creating its claim, so whichever is first
// owns it: driven in each order, then together, exactly one of them gets the turn.
test("a runner's claim and a retract never both take a queued turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omo-harness-retract-"));
  const turn = () => openTurn(dir, { message: "m", model: "m" });
  try {
    const ranFirst = (await turn()).turn_id;
    expect(await claimTurn(dir, ranFirst, "run")).toBe(true);
    const late = await withdrawTurn(dir, ranFirst);

    const retractedFirst = (await turn()).turn_id;
    const won = await withdrawTurn(dir, retractedFirst);
    const runnerAfter = await claimTurn(dir, retractedFirst, "run");

    const together = await Promise.all(
      Array.from({ length: 8 }, async () => {
        const { turn_id } = await turn();
        const [claimed, withdrawn] = await Promise.all([
          claimTurn(dir, turn_id, "run"),
          withdrawTurn(dir, turn_id),
        ]);
        return [claimed, withdrawn?.retracted];
      }),
    );

    expect(late).toMatchObject({ retracted: false });
    expect(late?.status).not.toBe("canceled");
    expect([won, runnerAfter]).toEqual([{ retracted: true, status: "canceled" }, false]);
    for (const [claimed, retracted] of together) expect(claimed).toBe(!retracted);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Resolves with what `pending` gives, or with "timed out" once `ms` pass first.
const within = async <T>(pending: Promise<T>, ms: number): Promise<T | "timed out"> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"timed out">((resolve) => {
    timer = setTimeout(() => resolve("timed out"), ms);
  });
  try {
    return await Promise.race([pending, late]);
  } finally {
    clearTimeout(timer);
  }
};

test("a retract ends the queued turn in the event stream at once, while the turn before it still runs", async () => {
  const thread = await queuedBehindHeld("ended by its retract");
  const stream = client.events({ thread, from_turn: SECOND })[Symbol.asyncIterator]();
  const ended = (async () => {
    for (;;) {
      const next = await stream.next();
      if (next.done === true) return undefined;
      if (next.value.kind === "turn_ended" && next.value.turn_id === SECOND) return next.value;
    }
  })();

  ok(await client.thread_retract({ thread, turn_id: SECOND }));
  const event = await within(ended, WAIT_MS);
  await stream.return(undefined);
  rig.release();
  await quiet(client, thread);
  const logged = readFileSync(eventsFile(dirOf(thread)), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): { seq: number; kind: string; turn_id: string } => JSON.parse(line));

  expect(event).toMatchObject({ kind: "turn_ended", turn_id: SECOND, status: "canceled" });
  expect(logged.filter((e) => e.kind === "turn_ended").map((e) => e.turn_id)).toEqual([
    SECOND,
    FIRST,
  ]);
  expect(logged.map((e) => e.seq)).toEqual(logged.map((_, at) => at + 1));
});
