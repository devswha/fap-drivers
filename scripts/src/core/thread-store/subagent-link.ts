import { join } from "node:path";
import { asText, isRecord } from "../disk/files.ts";
import { Refusal } from "../primitives/result.ts";

// A subagent's thread record names the parent it belongs to (fap#11). Its requests are raised and
// answered by the parent's runner, and it takes no message unless the harness offers one.

export type SubagentLink = {
  readonly parent_thread: string;
  /** The parent turn that started the child. */
  readonly parent_turn_id: string;
  readonly tool_call_id?: string;
  /** The harness's own id of the child. */
  readonly native_id: string;
};

export const subagentLink = (value: unknown): SubagentLink | undefined => {
  if (!isRecord(value)) return undefined;
  const parent_thread = asText(value["parent_thread"]);
  const parent_turn_id = asText(value["parent_turn_id"]);
  const native_id = asText(value["native_id"]);
  const tool_call_id = asText(value["tool_call_id"]);
  if (parent_thread === undefined || parent_turn_id === undefined || native_id === undefined)
    return undefined;
  return {
    parent_thread,
    parent_turn_id,
    native_id,
    ...(tool_call_id === undefined ? {} : { tool_call_id }),
  };
};

type Linked = { readonly thread: string; readonly subagent?: SubagentLink };

/** The thread whose runner holds a thread's requests: a subagent's parent, else the thread. */
export const holderDir = (stateDir: string, record: Linked): string =>
  join(stateDir, "threads", record.subagent?.parent_thread ?? record.thread);

/** A subagent takes no message: no harness the host drives offers one yet. */
export const refuseSubagentSend = (record: Linked): void => {
  if (record.subagent === undefined) return;
  throw new Refusal(
    "unsupported",
    `Thread ${record.thread} is a subagent, which takes no message.`,
    {
      next_action: "Send to its parent thread instead.",
      details: { reason: "subagent_message_unsupported", parent: record.subagent.parent_thread },
    },
  );
};
