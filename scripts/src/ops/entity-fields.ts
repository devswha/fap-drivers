import { s } from "../../vendor/surface/index.ts";

// What entity_cancel takes beside the thread's address: one entity of the running turn.

export const entityFields = {
  entity: s.enum(["tool_call", "terminal", "subagent"], {
    description: "What the entity is: a subagent is named by its thread id.",
  }),
  entity_id: s.string({ description: "Its id, as the turn's events name it." }),
};
