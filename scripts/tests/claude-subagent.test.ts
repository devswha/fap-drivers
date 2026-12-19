import { expect, test } from "bun:test";
import { join } from "node:path";
import type { HarnessEvent } from "../src/driver-kit/contract.ts";
import { parseFrame } from "../src/driver-kit/frames.ts";
import type { Frame } from "../src/driver-kit/specs.ts";
import { outcome, reduce, type Claude } from "../src/drivers/claude.ts";

// fap#11 on Claude Code, from a recorded run (Claude Code 2.1.332, --forward-subagent-text): the
// parent's Agent tool call starts a subagent that runs Bash and answers. task_started and
// task_notification are the parent's row; every frame carrying parent_tool_use_id is the child's.

const FIXTURE = join(import.meta.dir, "fixtures", "wire", "claude-subagent.ndjson");
const TASK = "toolu_recorded_9";
const CHILD_BASH = "toolu_recorded_10";

const play = async () => {
  const frames = (await Bun.file(FIXTURE).text()).split("\n").flatMap((line): Frame[] => {
    const frame = parseFrame(line);
    return frame === undefined ? [] : [frame];
  });
  let state: Claude = { model: "haiku" };
  const events: HarnessEvent[] = [];
  for (const frame of frames) {
    const [next, said] = reduce(state, frame);
    state = next;
    events.push(...said);
  }
  return { state, events };
};

const isChild = (event: HarnessEvent): boolean =>
  event.type === "vocabulary" && event.subagent !== undefined;

test("a recorded Claude Code subagent is the child's, and its work never reaches the parent turn", async () => {
  const { state, events } = await play();
  const child = events.filter(isChild);
  const parent = events.filter((event) => !isChild(event));
  const rows = parent.flatMap((event) =>
    event.type === "vocabulary" && event.event.kind === "subagent" ? [event.event] : [],
  );
  expect({
    rows: rows.map((row) => [row.thread, row.tool_call_id, row.state, row.agent_type]),
    childOf: [
      ...new Set(child.map((event) => (event.type === "vocabulary" ? event.subagent : ""))),
    ],
    childTools: child.flatMap((event) =>
      event.type === "vocabulary" && event.event.kind === "tool_call"
        ? [event.event.tool_call_id]
        : [],
    ),
    childSaid: child.some(
      (event) =>
        event.type === "vocabulary" &&
        event.event.kind === "message_chunk" &&
        JSON.stringify(event.event.content).includes("SUBAGENT_DONE"),
    ),
    parentTools: parent.flatMap((event) => (event.type === "tool_start" ? [event.id] : [])),
    parentText: parent.flatMap((event) => (event.type === "text" ? [event.text] : [])),
    parentNamesChildBash: JSON.stringify(parent).includes(CHILD_BASH),
    response: outcome(state, 0, null, "").response,
  }).toEqual({
    rows: [
      [TASK, TASK, "running", "general-purpose"],
      [TASK, TASK, "completed", undefined],
    ],
    childOf: [TASK],
    childTools: [CHILD_BASH, CHILD_BASH],
    childSaid: true,
    parentTools: [TASK],
    parentText: ["PARENT_OK"],
    parentNamesChildBash: false,
    response: "PARENT_OK",
  });
});
