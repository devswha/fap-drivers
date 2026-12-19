import { SUBAGENT_STATES, type SubagentState } from "../events/subagent.ts";
import type { VocabularyBody } from "../events/vocabulary.ts";
import type { FinalStatus } from "../thread-store/turns.ts";

export const ENDS: Readonly<Partial<Record<SubagentState, FinalStatus>>> = {
  idle: "success",
  completed: "success",
  failed: "error",
  cancelled: "canceled",
};

// A child's session can report its own end without another snapshot on the parent.
export const childState = (event: VocabularyBody): SubagentState | undefined => {
  if (event.kind === "request") return "requires_action";
  if (event.kind === "request_resolved") return "running";
  if (event.kind !== "state") return undefined;
  if (event.state === "idle") {
    if (event.stop_reason === "cancelled") return "cancelled";
    if (event.error || (event.stop_reason !== undefined && event.stop_reason !== "end_turn"))
      return "failed";
  }
  return SUBAGENT_STATES.find((state) => state === event.state);
};
