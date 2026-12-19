import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "../sdk.ts";
import { KIT_ENV } from "../src/conformance/protocol.ts";
import type { Preset } from "../src/driver-kit/capabilities.ts";
import { setCeilings } from "./support/ceilings.ts";
import { clientFor, ok, quiet, quietAll, refusal, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";
import { endProcess } from "./support/rig-runners.ts";
import { ThreadId } from "../src/core/primitives/ids.ts";
import { readLock } from "../src/core/process/lock.ts";
import { threadPath } from "../src/core/thread-store/store.ts";

// request_answer through the faces a caller uses: a thread created with `requests: "wait"` raises
// each of its harness's approvals as a pending request, thread_read lists it, and the first valid
// answer is the one the harness reads. The echo harness in approve mode asks one approval of each
// kind (command, file_change, permission, question, other) in turn.

const ECHO_DRIVER = join(import.meta.dir, "support", "echo-driver.ts");

let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  rig.set(KIT_ENV.mode, "approve");
  client = clientFor(rig);
  const drivers = testEnv(rig)["FAP_DRIVERS_PATH"] ?? "";
  writeFileSync(
    join(drivers, "asks.ts"),
    `export { driverRpcAsks as driver } from ${JSON.stringify(ECHO_DRIVER)};\n`,
  );
});

afterEach(async () => {
  try {
    await quietAll(client);
  } finally {
    rig.dispose();
  }
});

type Pending = {
  readonly request_id: string;
  readonly turn_id: string;
  readonly approval_kind?: string;
};

// The thread's pending request of `kind` (of `turn`, when named), once thread_read lists one.
const pendingOf = async (thread: string, kind: string, turn?: string): Promise<Pending> => {
  for await (const event of client.events({ thread, vocabulary: 2 })) {
    if (event.kind !== "request") continue;
    const read = ok(await client.thread_read({ thread }));
    const found = read.requests.find(
      (request) =>
        request.approval_kind === kind && (turn === undefined || request.turn_id === turn),
    );
    if (found !== undefined) return found;
  }
  throw new Error(`the thread ended before it asked for ${kind}`);
};

const decisions = (): { readonly request: string; readonly decision: string }[] =>
  readFileSync(process.env[KIT_ENV.record] ?? "", "utf8")
    .split("\n")
    .filter((line) => line.includes('"approval"'))
    .map((line) => JSON.parse(line));

const create = async (requests: "wait" | "preset", preset: Preset = "full-access") =>
  ok(
    await client.thread_create({
      harness: "echo-rpc-asks",
      prompt: "ask me",
      requests,
      permission_preset: preset,
    }),
  ).thread.thread;

test("with wait, each approval waits for request_answer, and the harness reads the option chosen", async () => {
  const thread = await create("wait");
  const command = await pendingOf(thread, "command");
  const read = ok(await client.thread_read({ thread }));
  expect(read.requests).toEqual([
    expect.objectContaining({
      request_id: command.request_id,
      request_kind: "permission",
      approval_kind: "command",
      options: [
        { option_id: "allow", name: "Allow", option_kind: "allow_once" },
        { option_id: "decline", name: "Decline", option_kind: "reject_once" },
      ],
    }),
  ]);
  const answered = await client.request_answer({
    thread,
    request_id: command.request_id,
    option_id: "decline",
  });
  expect(ok(answered)).toMatchObject({
    thread,
    request_id: command.request_id,
    outcome: "answered",
  });
  const again = await client.request_answer({
    thread,
    request_id: command.request_id,
    option_id: "allow",
  });
  expect(refusal(again)).toEqual({ code: "already_answered", reason: undefined });
  for (const kind of ["file_change", "permission", "question", "other"]) {
    const pending = await pendingOf(thread, kind);
    ok(await client.request_answer({ thread, request_id: pending.request_id, option_id: "allow" }));
  }
  await quiet(client, thread);
  expect(decisions().map((line) => [line.request, line.decision])).toEqual([
    ["command", "decline"],
    ["file_change", "allow"],
    ["permission", "allow"],
    ["question", "allow"],
    ["other", "allow"],
  ]);
  expect(ok(await client.thread_read({ thread })).requests).toEqual([]);
});

test("under the preset no request waits: the table answers and the event pair records it", async () => {
  const thread = await create("preset", "accept-edits");
  const kinds: string[] = [];
  for await (const event of client.events({ thread, vocabulary: 2, until_idle: true }))
    if (event.kind === "request_resolved") kinds.push(event["outcome"]);
  expect(kinds).toEqual(["auto", "auto", "auto", "auto", "auto"]);
  expect(decisions().map((line) => line.decision)).toEqual([
    "decline",
    "allow",
    "decline",
    "decline",
    "decline",
  ]);
});

test("an allow over the caller's preset ceiling is scope_denied; a decline is not", async () => {
  const thread = await create("wait");
  const command = await pendingOf(thread, "command");
  setCeilings(rig.base, JSON.stringify({ preset_ceiling: "accept-edits" }));
  const allow = await client.request_answer({
    thread,
    request_id: command.request_id,
    option_id: "allow",
  });
  expect(refusal(allow)).toEqual({ code: "scope_denied", reason: "preset_ceiling" });
  ok(await client.request_answer({ thread, request_id: command.request_id, option_id: "decline" }));
  const edit = await pendingOf(thread, "file_change");
  ok(await client.request_answer({ thread, request_id: edit.request_id, option_id: "allow" }));
  ok(await client.thread_interrupt({ thread }));
  await quiet(client, thread);
});

test("an unknown request is not_found, a wrong option invalid_arguments, and one an interrupt cancelled already_answered", async () => {
  const thread = await create("wait");
  const command = await pendingOf(thread, "command");
  const unknown = await client.request_answer({ thread, request_id: "r-none", option_id: "allow" });
  const wrong = await client.request_answer({
    thread,
    request_id: command.request_id,
    option_id: "maybe",
  });
  expect([refusal(unknown), refusal(wrong)]).toEqual([
    { code: "not_found", reason: undefined },
    { code: "invalid_arguments", reason: undefined },
  ]);
  ok(await client.thread_interrupt({ thread }));
  await quiet(client, thread);
  const late = await client.request_answer({
    thread,
    request_id: command.request_id,
    option_id: "allow",
  });
  expect(refusal(late)).toEqual({ code: "already_answered", reason: undefined });
  const resolved: string[] = [];
  for await (const event of client.events({
    thread,
    vocabulary: 2,
    replay: true,
    until_idle: true,
  }))
    if (event.kind === "request_resolved") resolved.push(event["outcome"]);
  expect(resolved).toEqual(["cancelled", "cancelled", "cancelled", "cancelled", "cancelled"]);
  expect(decisions().map((line) => line.decision)).toEqual([
    "decline",
    "decline",
    "decline",
    "decline",
    "decline",
  ]);
});

test("a request whose runner died is listed no more, cannot be answered, and ends cancelled when a runner takes the thread", async () => {
  const thread = await create("wait");
  const command = await pendingOf(thread, "command");
  const dir = threadPath(client.settings.stateDir, ThreadId(thread));
  const runner = (await readLock(dir))?.pid;
  if (runner === undefined) throw new Error("the turn has no runner");
  expect(endProcess(runner)).toBe(true);

  expect(ok(await client.thread_read({ thread })).requests).toEqual([]);
  const late = await client.request_answer({
    thread,
    request_id: command.request_id,
    option_id: "allow",
  });
  expect(refusal(late)).toEqual({ code: "approval_unavailable", reason: undefined });

  const again = ok(await client.thread_send({ thread, message: "again", delivery: "follow_up" }));
  if (!("turn_id" in again)) throw new Error("the send queued no turn");
  const next = await pendingOf(thread, "command", again.turn_id);
  expect(next.turn_id).not.toBe(command.turn_id);
  ok(await client.thread_interrupt({ thread }));
  await quiet(client, thread);
  const outcomes = new Map<string, unknown>();
  for await (const event of client.events({
    thread,
    vocabulary: 2,
    replay: true,
    until_idle: true,
  }))
    if (event.kind === "request_resolved") outcomes.set(event["request_id"], event["outcome"]);
  expect(outcomes.get(command.request_id)).toBe("cancelled");
}, 60_000);

test("a thread created with an answer window records it and reads it back", async () => {
  const created = ok(
    await client.thread_create({ harness: "echo-rpc-asks", requests: { answer_ms: 30_000 } }),
  );
  expect(created.thread.requests).toEqual({ answer_ms: 30_000 });
  const bad = await client.call("thread_create", { harness: "echo-rpc-asks", requests: "later" });
  const long = await client.call("thread_create", {
    harness: "echo-rpc-asks",
    requests: { answer_ms: 0.5 },
  });
  expect(refusal(long)).toMatchObject({ code: "invalid_arguments" });
  expect(refusal(bad)).toMatchObject({ code: "invalid_arguments" });
});
