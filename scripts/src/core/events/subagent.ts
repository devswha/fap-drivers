import type { Json } from "../disk/files.ts";

// A subagent: a child thread a harness started on its own inside one of the parent's turns
// (fap#11). The parent's stream holds one `subagent` row per child, upserted as the child
// changes; the child's own messages, tool calls and requests are on the child's stream.

/** Where a subagent is in its work, as the parent's row says it. */
export const SUBAGENT_STATES = [
  "running",
  "requires_action",
  "idle",
  "completed",
  "failed",
  "cancelled",
  "unknown",
] as const;
export type SubagentState = (typeof SUBAGENT_STATES)[number];

/**
 * A child thread the harness started inside one of the parent's turns: one row on the parent's
 * stream, upserted as the child changes. A driver names the child by its own id in `thread`; the
 * core gives it the child's thread id, `native_id` and `parent_turn_id` before it is written.
 */
export type SubagentBody = {
  readonly kind: "subagent";
  /** The child's thread id. */
  readonly thread: string;
  /** The parent turn that started it. */
  readonly parent_turn_id?: string;
  /** The parent's tool call that launched it, where the harness names one. */
  readonly tool_call_id?: string;
  /** The harness's own id of the child, for diagnostics. */
  readonly native_id?: string;
  readonly title?: string;
  readonly description?: string;
  readonly agent_type?: string;
  readonly cwd?: string;
  readonly additional_directories?: readonly string[];
  readonly state?: SubagentState;
  /** The state as the harness sent it whole (ACP's snapshot: stop reason, usage, background). */
  readonly state_snapshot?: Json;
  /** The child's open request, while `state` is `requires_action`. */
  readonly request_id?: string;
  /** True when the parent turn was interrupted while this non-cancellable child kept running. */
  readonly orphaned?: boolean;
  /** What a caller may do to the child now: `cancel` (entity_cancel), `message` (thread_send). */
  readonly capabilities?: {
    readonly cancel?: Json;
    readonly message?: Json;
    readonly _meta?: Json;
  };
};
