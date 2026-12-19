import { cancelEntity } from "../core/calls/entity-cancel.ts";
import { refuseEntities } from "../device/tools-route.ts";
import { operation } from "./define.ts";
import { inputs } from "./fields.ts";

export function entityOps() {
  const entity_cancel_op = operation(
    {
      name: "entity_cancel",
      description: "Stop one tool call or terminal of a running turn.",
      input: inputs.entity_cancel,
      access: "operate",
      retry: "write",
      mutation: "cancel_entity",
      carries: "neither",
      internal: false,
    },
    ({ settings, name, bound, runtime }, parse, input) =>
      runtime.routesFor(settings, name, bound)(
        parse,
        (p, place) => cancelEntity(place, p),
        (r, p) =>
          runtime.forward(settings, r, "entity_cancel", p, (a) =>
            runtime.decodeAs("entity_cancelled", r.device, a),
          ),
        (r) => refuseEntities(r),
        undefined,
        input,
      ),
  );
  return { entity_cancel: entity_cancel_op };
}
