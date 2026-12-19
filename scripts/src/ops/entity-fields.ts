import { s } from "../../vendor/surface/index.ts";

// What entity_cancel takes beside the thread's address: one entity of the running turn.

export const entityFields = {
  entity: s.enum(["tool_call", "terminal"], { description: "What the entity is." }),
  entity_id: s.string({ description: "Its id, as the turn's events name it." }),
};
