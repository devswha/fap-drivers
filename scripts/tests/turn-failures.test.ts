import { afterEach, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";
import { connect, type Harness } from "../sdk.ts";
import type { EventLog } from "../src/core/events/events.ts";
import { narrate } from "../src/core/events/narrate.ts";
import { decodeAs } from "../src/device/decode.ts";
import { TurnId } from "../src/core/primitives/ids.ts";
import type { HarnessEvent } from "../src/driver-kit/contract.ts";
import { reduce as omoReduce } from "../src/driver-kit/omo-rpc-frames.ts";
import { reduce as claudeReduce } from "../src/drivers/claude.ts";
import { ok, quiet, quietAll, testEnv } from "./support/client.ts";
import { makeRig, type Rig } from "./support/rig.ts";

// A turn's failed tool calls, folded as the turn streams and read back with thread_read.

const silent: EventLog = { append: () => undefined, end: () => false };

const failuresOf = (events: readonly HarnessEvent[]) => {
  const narrator = narrate(silent, TurnId("t0001"));
  for (const event of events) narrator.emit(event);
  return narrator.failures();
};

const call = (
  id: string,
  name: string,
  input: unknown,
  end: { readonly failed: boolean; readonly exit_code?: number },
): HarnessEvent[] => [
  { type: "tool_start", id, name, input },
  { type: "tool_end", id, output: "", ...end },
];

const shell = (id: string, command: string, failed: boolean, exit_code?: number) =>
  call(id, "Bash", { command }, { failed, ...(exit_code === undefined ? {} : { exit_code }) });

test("every failed tool call counts, and a turn without failures reads zero", () => {
  expect(failuresOf([])).toEqual({ count: 0, since_last_edit: 0 });
  expect(
    failuresOf([
      ...shell("a", "bun test", true, 1),
      ...call("b", "Read", { file_path: "missing" }, { failed: true }),
      ...shell("c", "ls", false, 0),
    ]),
  ).toEqual({ count: 2, since_last_edit: 2 });
});

test("a search or compare probe's exit 1 is an answer, not a failure", () => {
  const probes = [
    "rg needle src",
    "grep -n 'a|b' file.ts",
    "egrep x y",
    "fgrep x y",
    "test -f missing",
    "[ -d missing ]",
    "diff a b",
    "LC_ALL=C /usr/bin/grep x y",
    "/bin/bash -lc 'rg -n \"x;y\" .'",
  ];
  expect(failuresOf(probes.flatMap((command, at) => shell(String(at), command, true, 1)))).toEqual({
    count: 0,
    since_last_edit: 0,
  });
});

test("a probe counts when its exit is not 1, when it is chained, or when no exit code is told", () => {
  const counted = [
    shell("a", "rg needle src", true, 2),
    shell("b", "grep x file | head -1", true, 1),
    shell("c", "cd src && rg needle", true, 1),
    shell("d", "rg needle; echo done", true, 1),
    shell("e", "rg needle src", true),
    call("f", "Grep", { pattern: "needle" }, { failed: true, exit_code: 1 }),
  ];
  expect(failuresOf(counted.flat())).toEqual({ count: 6, since_last_edit: 6 });
});

test("since_last_edit restarts at a successful edit and a failed edit is one more failure", () => {
  expect(
    failuresOf([
      ...shell("a", "bun test", true, 1),
      ...shell("b", "bun run lint", true, 1),
      ...call("c", "Edit", { file_path: "a.ts" }, { failed: false }),
      ...shell("d", "bun test", true, 1),
      ...call("e", "write", { path: "b.ts" }, { failed: true }),
    ]),
  ).toEqual({ count: 4, since_last_edit: 2 });
  expect(
    failuresOf([
      ...shell("a", "bun test", true, 1),
      ...call("b", "apply_patch", { changes: [] }, { failed: false }),
    ]),
  ).toEqual({ count: 1, since_last_edit: 0 });
});

// The answers below are the shapes the harnesses write: Claude Code 2.1.321's Bash tool (its
// output, then `Exit code <n>` on a last line; or that line first when the shell threw) and an omo
// session's recorded bash answer (output, a blank line, `Command exited with code <n>`).
test("Claude Code's and pi's failed shell answers tell their exit code", () => {
  const claudeEnd = (content: unknown) =>
    claudeReduce(
      { model: "m" },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: true, content }] },
      },
    )[1];
  const omoEnd = (text: string) =>
    omoReduce(
      { answered: false, aborted: false },
      {
        type: "tool_execution_end",
        toolCallId: "a",
        isError: true,
        result: { content: [{ type: "text", text }] },
      },
      undefined,
    )[1];

  expect(claudeEnd("src/a.ts:1:oops\nExit code 1")).toMatchObject([{ exit_code: 1 }]);
  expect(claudeEnd("Exit code 1")).toMatchObject([{ exit_code: 1 }]);
  expect(claudeEnd([{ type: "text", text: "Exit code 2\nboom\n" }])).toMatchObject([
    { exit_code: 2 },
  ]);
  expect(claudeEnd("File does not exist.")[0]).not.toHaveProperty("exit_code");
  expect(claudeEnd("a\nExit code 1 of 3 runs\nb")[0]).not.toHaveProperty("exit_code");
  expect(omoEnd("/usr/bin/docker\n29.9.3\n0.171.0\n\nCommand exited with code 1")).toMatchObject([
    { exit_code: 1 },
  ]);
  expect(omoEnd("Tool not found")[0]).not.toHaveProperty("exit_code");
});

test("a device's read keeps its turn's failures, and a malformed one is not a read", () => {
  const answer = (failures: unknown) => ({
    device: "far",
    thread: {
      thread: "th_1",
      name: "n",
      harness: "codex",
      status: "idle",
      cwd: "/",
      model: "m",
      permission_preset: "full-access",
      handed_skills: 0,
      memory_dirs: [],
      turns: 1,
      queued: 0,
      created_at: "",
      updated_at: "",
    },
    items: [],
    truncated: false,
    turn: {
      turn_id: "t0001",
      status: "success",
      remote_result_path: "r",
      remote_events_path: "e",
      failures,
    },
  });

  const read = decodeAs("read", "far", answer({ count: 3, since_last_edit: 1 }));

  expect(read.turn?.failures).toEqual({ count: 3, since_last_edit: 1 });
  expect(() => decodeAs("read", "far", answer({ count: "3" }))).toThrow();
});

const FAKE_CODEX = join(import.meta.dir, "support", "fake-codex.ts");
let rig: Rig;
let client: Harness;

beforeEach(() => {
  rig = makeRig();
  client = connect({
    env: { ...testEnv(rig), FAKE_CODEX_WIRE: "codex-failures" },
    home: rig.base,
    bins: { codex: FAKE_CODEX },
  });
});

afterEach(async () => {
  rig.release();
  await quietAll(client);
  rig.dispose();
});

test("thread_read's turn carries the failures of a codex turn, its rg miss left out", async () => {
  const { thread } = ok(await client.thread_create({ harness: "codex", prompt: "go" })).thread;
  await quiet(client, thread);

  const read = ok(await client.thread_read({ thread }));

  expect(read.turn?.status).toBe("success");
  expect(read.turn?.failures).toEqual({ count: 2, since_last_edit: 2 });
  expect(read.thread.last_turn?.failures).toEqual({ count: 2, since_last_edit: 2 });
});
