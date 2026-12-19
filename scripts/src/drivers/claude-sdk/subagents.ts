import { asText, isRecord } from "../../core/disk/files.ts";
import type { SubagentBody } from "../../core/events/subagent.ts";
import type { VocabularyBody } from "../../core/events/vocabulary.ts";
import type { HarnessEvent } from "../../driver-kit/contract.ts";
import type { Frame } from "../../driver-kit/specs.ts";

// Claude Code's subagents (fap#11). A Task tool call starts one: `task_started` names it by the
// tool call that launched it, every message it says carries that id as `parent_tool_use_id`, and
// `task_notification` ends it. The child is named by that tool call id, which every one of its
// frames carries; its messages become the child's own events, never the parent turn's.

const ENDED: Readonly<Record<string, SubagentBody["state"]>> = {
  completed: "completed",
  failed: "failed",
  stopped: "cancelled",
};

const vocabulary = (event: VocabularyBody, subagent?: string): HarnessEvent => ({
  type: "vocabulary",
  event,
  ...(subagent === undefined ? {} : { subagent }),
});

/** The child a frame belongs to: the Task tool call it runs under, or undefined for the parent's. */
export const childOf = (frame: Frame): string | undefined => asText(frame["parent_tool_use_id"]);

/** The parent's row a `task_started` or `task_notification` record says, or undefined. */
export const taskRow = (frame: Frame): SubagentBody | undefined => {
  if (frame["type"] !== "system") return undefined;
  const native = asText(frame["tool_use_id"]);
  if (native === undefined) return undefined;
  const row = {
    kind: "subagent",
    thread: native,
    native_id: native,
    tool_call_id: native,
  } as const;
  if (frame["subtype"] === "task_started") {
    const title = asText(frame["description"]);
    const agent_type = asText(frame["subagent_type"]);
    return {
      ...row,
      state: "running",
      ...(title === undefined ? {} : { title }),
      ...(agent_type === undefined ? {} : { agent_type }),
    };
  }
  if (frame["subtype"] === "task_notification") {
    const state = ENDED[asText(frame["status"]) ?? ""] ?? "unknown";
    return { ...row, state };
  }
  return undefined;
};

/** The parent's row as an event: a subagent row is the parent turn's. */
export const rowEvent = (row: SubagentBody): HarnessEvent => vocabulary(row);

const blocksOf = (frame: Frame): readonly unknown[] => {
  const message = frame["message"];
  const content = isRecord(message) ? message["content"] : undefined;
  return Array.isArray(content) ? content : [];
};

const assistantBlock = (frame: Frame, block: unknown, at: number): VocabularyBody[] => {
  if (!isRecord(block)) return [];
  const message = frame["message"];
  const id =
    (isRecord(message) ? asText(message["id"]) : undefined) ?? asText(frame["uuid"]) ?? "m";
  switch (block["type"]) {
    case "text": {
      const text = asText(block["text"]) ?? "";
      if (text === "") return [];
      return [
        {
          kind: "message_chunk",
          message_id: id,
          role: "assistant",
          content: { type: "text", text },
        },
      ];
    }
    case "thinking": {
      const text = asText(block["thinking"]) ?? "";
      if (text === "") return [];
      return [
        {
          kind: "message_chunk",
          message_id: `${id}-t${at}`,
          role: "thought",
          content: { type: "text", text },
        },
      ];
    }
    case "tool_use": {
      const name = asText(block["name"]) ?? "tool";
      return [
        {
          kind: "tool_call",
          tool_call_id: asText(block["id"]) ?? `${id}-${at}`,
          name,
          title: name,
          status: "in_progress",
          raw_input: block["input"],
        },
      ];
    }
    default:
      return [];
  }
};

const toolResult = (block: unknown): VocabularyBody[] => {
  if (!isRecord(block) || block["type"] !== "tool_result") return [];
  const content = block["content"];
  const text = typeof content === "string" ? content : JSON.stringify(content ?? "");
  return [
    {
      kind: "tool_call",
      tool_call_id: asText(block["tool_use_id"]) ?? "tool",
      status: block["is_error"] === true ? "failed" : "completed",
      ...(text === "" ? {} : { content: [{ type: "content", content: { type: "text", text } }] }),
    },
  ];
};

/** The events a child's assistant or user frame says, each said as that child's. */
export const childEvents = (frame: Frame, native: string): HarnessEvent[] => {
  const blocks = blocksOf(frame);
  const events =
    frame["type"] === "assistant"
      ? blocks.flatMap((block, at) => assistantBlock(frame, block, at))
      : frame["type"] === "user"
        ? blocks.flatMap(toolResult)
        : [];
  return events.map((event) => vocabulary(event, native));
};
