import { isThreadId } from "../core/primitives/ids.ts";
import type { Pointer } from "./pointers.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { Refusal } from "../core/primitives/result.ts";
import { plainOf } from "./machine-drafts.ts";
import { LOCAL } from "./reach.ts";
import { relayRoster } from "./relay-roster.ts";
// Account device IDs on the wire are 32 hex digits. Other opaque IDs are proven by
// the roster, not by assuming a label or this caller's hostname is portable.
const wireId = (value: string | undefined) => value !== undefined && /^[0-9a-f]{32}$/i.test(value);
export const toolsOwner = async (
  settings: Settings,
  placement: string,
  reported?: string,
): Promise<string> => {
  const bound = wireId(placement) || settings.createPlace?.machine.relay.includes(placement);
  if (reported && wireId(reported) && (!bound || placement === reported)) return reported;
  if (bound && (!reported || !wireId(reported))) return placement;
  if (!bound) {
    const roster = await relayRoster(settings);
    if (typeof roster !== "string") {
      const candidates = roster.rows.filter((r) =>
        placement === LOCAL ? r.self : r.id === placement || plainOf(r.name) === plainOf(placement),
      );
      const matches = reported
        ? candidates.filter((r) => r.id === reported || plainOf(r.name) === plainOf(reported))
        : candidates;
      if (matches.length === 1 && matches[0]) return matches[0].id;
    }
  }
  throw new Refusal(
    "device_unavailable",
    "The tools did not establish a stable receiver device ID.",
    { details: { reason: "device_unresolved" } },
  );
};

export const createdId = (id: string | undefined, pointer: Pointer) => {
  if (id !== undefined && isThreadId(id)) return id;
  throw new Refusal(
    "device_unavailable",
    "The tools create reply did not establish a whole thread ID.",
    {
      details: {
        reason: "delivery_unknown",
        cause: "not_a_whole_id",
        operation: "thread_create",
        device: pointer.device,
        pointer: pointer.id,
        idempotency_key: pointer.idempotency_key,
      },
    },
  );
};
