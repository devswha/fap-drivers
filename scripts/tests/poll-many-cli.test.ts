import { afterEach, beforeEach, expect, test } from "bun:test";
import { basename } from "node:path";
import { openEventLog } from "../src/core/events/events.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import { PROTOCOL } from "../src/device/protocol.ts";
import { BUN, CLI, run } from "./support/cli-run.ts";
import { makeRig, type Rig } from "./support/rig.ts";

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(() => {
  rig.dispose();
});

const turn = TurnId("t0001");
const cli = (protocol = PROTOCOL) => [
  BUN,
  CLI,
  "stream",
  "poll-many",
  "--protocol",
  protocol,
  "--wait-ms",
  "0",
];

test("the CLI returns ordered cursors per spec, isolating stale selectors and malformed rows", async () => {
  const dir = await rig.thread({ mode: "print" });
  const thread = basename(dir);
  const log = openEventLog(dir);
  log.append(turn, { kind: "assistant", text: "legacy" });
  log.append(turn, { v: 2, kind: "plan_removed", plan_id: "p" });
  log.append(turn, { kind: "thinking", text: "filtered by both" });
  const spec = { thread, byId: true };
  const input = [
    { thread: "echo", byId: false, replay: true },
    { thread: "echo", byId: true },
    { ...spec, vocabulary: 2, from_seq: 2, until_idle: true },
    { ...spec, vocabulary: 3 },
    { ...spec, from_seq: 9 },
    { ...spec, all_scopes: true },
  ];

  const result = await run(rig, cli(), JSON.stringify(input));
  expect(result.exit_code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([
    {
      thread: "echo",
      active: false,
      seq: 3,
      events: [expect.objectContaining({ seq: 1, text: "legacy" })],
    },
    {
      thread: "echo",
      error: expect.objectContaining({
        code: "not_found",
        details: { thread: "echo", reason: "not_a_whole_id" },
      }),
    },
    {
      thread,
      active: false,
      seq: 3,
      events: [expect.objectContaining({ seq: 2, kind: "plan_removed" }), { kind: "idle" }],
    },
    { thread, error: expect.objectContaining({ code: "invalid_arguments" }) },
    { thread, active: false, seq: 8, events: [] },
    { thread, error: expect.objectContaining({ code: "invalid_arguments" }) },
  ]);
});

test("the CLI refuses a different protocol and malformed input", async () => {
  for (const [protocol, input] of [
    ["outdated", "[]"],
    [PROTOCOL, "{"],
    [PROTOCOL, "{}"],
  ] as const) {
    const result = await run(rig, cli(protocol), input);
    expect(result.exit_code).toBe(1);
    expect(result.stdout).toBe("");
  }
});

test("only opt-in successes carry a token; the CLI refuses malformed tokens", async () => {
  const thread = basename(await rig.thread({ mode: "print" }));
  const spec = { thread, byId: true };
  const input = JSON.stringify([spec, { ...spec, thread: "bad-id" }]);
  const result = await run(rig, [...cli(), "--wake-since", "initial"], input);
  expect(result.exit_code).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([
    {
      thread,
      seq: 0,
      active: false,
      events: [],
      wake_token: expect.stringMatching(/^[a-zA-Z0-9.-]+$/),
    },
    { thread: "bad-id", error: expect.objectContaining({ code: "not_found" }) },
  ]);
  for (const suffix of [[], ["a/b"], ["ok\n"]]) {
    expect((await run(rig, [...cli(), "--wake-since", ...suffix], input)).exit_code).toBe(1);
  }
});
