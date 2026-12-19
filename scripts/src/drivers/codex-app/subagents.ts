import { asText, isRecord } from "../../core/disk/files.ts";
import type { SubagentBody, SubagentState } from "../../core/events/subagent.ts";
import type { VocabularyBody } from "../../core/events/vocabulary.ts";
import type { HarnessEvent } from "../../driver-kit/contract.ts";
import type { Frame } from "../../driver-kit/specs.ts";

// Codex's subagents (fap#11). A `collabAgentToolCall` item of the parent names each child thread
// it reaches in `receiverThreadIds` and their states in `agentsStates`: a `spawnAgent` call starts
// one. Each child is a thread of the app server's own, whose notifications carry its `threadId`;
// they become the child's events, never the parent turn's.

const STATES: Readonly<Record<string, SubagentState>> = {
  pendingInit: "running",
  running: "running",
  interrupted: "cancelled",
  completed: "completed",
  errored: "failed",
  shutdown: "completed",
  notFound: "unknown",
};

const vocabulary = (event: VocabularyBody, subagent?: string): HarnessEvent => ({
  type: "vocabulary",
  event,
  ...(subagent === undefined ? {} : { subagent }),
});

const stateOf = (states: unknown, child: string): SubagentState | undefined => {
  const entry = isRecord(states) ? states[child] : undefined;
  const status = isRecord(entry) ? asText(entry["status"]) : undefined;
  return status === undefined ? undefined : (STATES[status] ?? "unknown");
};

const ACTIVITY: Readonly<Record<string, SubagentState>> = {
  started: "running",
  interacted: "running",
  interrupted: "cancelled",
  completed: "completed",
};

// A `subAgentActivity` item names one child by `agentThreadId` and says it started, was given
// more work, was interrupted or completed; `agentPath` is the name the parent gave it.
const activityRow = (item: Frame): readonly SubagentBody[] => {
  const child = asText(item["agentThreadId"]);
  if (child === undefined || child === "") return [];
  const kind = asText(item["kind"]) ?? "";
  const title = asText(item["agentPath"])?.split("/").at(-1);
  const tool_call_id = kind === "started" ? asText(item["id"]) : undefined;
  return [
    {
      kind: "subagent",
      thread: child,
      native_id: child,
      state: ACTIVITY[kind] ?? "unknown",
      ...(tool_call_id === undefined ? {} : { tool_call_id }),
      ...(title === undefined || title === "" ? {} : { title }),
    },
  ];
};

/** The children a parent's collab tool call or subagent activity names, and the parent's row for each. */
export const collabRows = (item: Frame): readonly SubagentBody[] => {
  if (item["type"] === "subAgentActivity") return activityRow(item);
  if (item["type"] !== "collabAgentToolCall") return [];
  const receivers = Array.isArray(item["receiverThreadIds"]) ? item["receiverThreadIds"] : [];
  const tool_call_id = asText(item["id"]);
  const spawned = item["tool"] === "spawnAgent";
  const description = spawned ? asText(item["prompt"]) : undefined;
  return receivers.flatMap((child): SubagentBody[] => {
    if (typeof child !== "string" || child === "") return [];
    const state = stateOf(item["agentsStates"], child) ?? (spawned ? "running" : undefined);
    return [
      {
        kind: "subagent",
        thread: child,
        native_id: child,
        ...(spawned && tool_call_id !== undefined ? { tool_call_id } : {}),
        ...(description === undefined ? {} : { description }),
        ...(state === undefined ? {} : { state }),
      },
    ];
  });
};

export const rowEvents = (rows: readonly SubagentBody[]): HarnessEvent[] =>
  rows.map((row) => vocabulary(row));

const itemEvents = (item: Frame, done: boolean): VocabularyBody[] => {
  const id = asText(item["id"]) ?? "item";
  switch (item["type"]) {
    case "agentMessage": {
      const text = asText(item["text"]) ?? "";
      if (!done || text === "") return [];
      return [
        {
          kind: "message_chunk",
          message_id: id,
          role: "assistant",
          content: { type: "text", text },
        },
      ];
    }
    case "commandExecution": {
      const output = asText(item["aggregatedOutput"]) ?? "";
      const exit = item["exitCode"];
      const failed = item["status"] !== "completed" || (typeof exit === "number" && exit !== 0);
      return [
        {
          kind: "tool_call",
          tool_call_id: id,
          name: "shell",
          title: "shell",
          raw_input: { command: asText(item["command"]) ?? "" },
          status: done ? (failed ? "failed" : "completed") : "in_progress",
          ...(done && output !== ""
            ? { content: [{ type: "content", content: { type: "text", text: output } }] }
            : {}),
        },
      ];
    }
    default:
      return [];
  }
};

/**
 * What one notification of a known child thread says, as that child's events: its items, and
 * the end of its turn as the parent's row going idle. Any other notification says nothing.
 */
export const childFrame = (method: unknown, params: Frame, child: string): HarnessEvent[] => {
  const item = isRecord(params["item"]) ? params["item"] : undefined;
  if (method === "item/started" && item !== undefined)
    return itemEvents(item, false).map((event) => vocabulary(event, child));
  if (method === "item/completed" && item !== undefined)
    return itemEvents(item, true).map((event) => vocabulary(event, child));
  if (method === "turn/completed")
    return [vocabulary({ kind: "subagent", thread: child, native_id: child, state: "idle" })];
  return [];
};
