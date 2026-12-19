import { expect, test } from "bun:test";
import { join } from "node:path";
import type { HarnessEvent } from "../src/driver-kit/contract.ts";
import { parseFrame } from "../src/driver-kit/frames.ts";
import type { Frame } from "../src/driver-kit/specs.ts";
import { reduce, turnState, type CodexTurn } from "../src/drivers/codex-app/frames.ts";

// fap#11 on the Codex app server, from a recorded run (codex 0.173.0): the parent spawns one
// subagent, which runs a shell command and answers. The child's thread frames are the child's
// events, the parent's subAgentActivity items are its row, and the parent says only its own.

const FIXTURE = join(import.meta.dir, "fixtures", "wire", "codex-app-subagent.ndjson");
const CHILD = "00000000-0000-4000-8000-000000000007";

const play = async () => {
  const frames = (await Bun.file(FIXTURE).text()).split("\n").flatMap((line): Frame[] => {
    const frame = parseFrame(line);
    return frame === undefined || frame["__sent"] !== undefined || frame["__recorded"] !== undefined
      ? []
      : [frame];
  });
  const started = frames.find((frame) => frame["id"] === 2)?.["result"];
  const thread = JSON.stringify(started).match(/"thread":\{"id":"([^"]+)"/)?.[1] ?? "";
  let state: CodexTurn = turnState("3", thread);
  const events: HarnessEvent[] = [];
  for (const frame of frames) {
    const [next, said] = reduce(state, frame);
    state = next;
    events.push(...said);
  }
  return { state, events };
};

test("a Codex subagent's frames are the child's events, and the parent turn never says them", async () => {
  const { state, events } = await play();
  const vocabulary = events.flatMap((event) => (event.type === "vocabulary" ? [event] : []));
  const parentOwn = events.filter(
    (event) => event.type !== "vocabulary" || event.subagent === undefined,
  );
  expect({
    end: state.end,
    children: state.children,
    states: vocabulary.flatMap((event) =>
      event.event.kind === "subagent" && event.subagent === undefined ? [event.event.state] : [],
    ),
    childKinds: vocabulary.flatMap((event) => (event.subagent === CHILD ? [event.event.kind] : [])),
    parentLeak: JSON.stringify(parentOwn).includes("SUBAGENT_DONE"),
    answer: events.flatMap((event) => (event.type === "text" ? [event.text] : [])).at(-1),
  }).toEqual({
    end: "completed",
    children: [CHILD],
    states: ["running", "running", "completed", "idle", "completed"],
    childKinds: ["message_chunk", "tool_call", "tool_call", "message_chunk"],
    parentLeak: false,
    answer: "\n\nPARENT_OK",
  });
});
