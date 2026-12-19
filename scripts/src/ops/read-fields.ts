import { s } from "../../vendor/surface/index.ts";
import { MAX_BYTES } from "../core/events/transcript.ts";

// The fields of a read and of a wait for a thread's turns; ops/fields.ts builds the inputs.

export const cursor = s.string({ description: "An earlier read's next_cursor: older items." });
/** The longest a read or a graceful close waits for a thread's turns, in ms. */
const MAX_WAIT_MS = 600_000;
export const max_bytes = s.integer({
  minimum: 1,
  maximum: MAX_BYTES,
  description: `Default 131072, at most ${MAX_BYTES}.`,
});
export const wait_ms = s.integer({
  minimum: 1,
  maximum: MAX_WAIT_MS,
  description: `Wait for the running turn first; at most ${MAX_WAIT_MS}.`,
});
export const limit = s.number({ description: "How many newest items, 1 to 200. Default 60." });
export const view = s.enum(["messages", "full"], {
  description: "Default: messages, a tool item as one line naming it; full keeps it whole.",
});
