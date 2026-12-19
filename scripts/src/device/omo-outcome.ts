import { isRecord } from "../core/disk/files.ts";
import { receiptFrom, Refusal } from "../core/primitives/result.ts";

// What an answer means for a call that changes a thread: it did not and cannot have changed
// anything (`not_delivered`), the create opened its thread but its first prompt did not start
// (`opened`), or nobody can say (`unknown`). Only a call that was not delivered may be retried,
// sent another way, or queued; an unknown one is never sent again and is reported as
// delivery_unknown. A code of omo is `not_delivered` for an op only where omo raises it before
// that op changes anything: a lookup, an argument or a state it refuses. Any other code, one omo
// may give after a first step took effect (an alias claimed, a session opened, deliveries dropped,
// a turn stopped), and any code not listed, is unknown. Unknown by that rule, as omo 5.1.83 raises
// them: idempotency_in_progress (an earlier call of the key may still run), transport_closed (the
// answer was lost), turn_active (a close that stopped the turn or put messages back),
// foreign_live_owner (a close that released this tool's hold on a session another client holds),
// overloaded on a send (a wake limit keeps the message queued), and approval_route_locked,
// approval_unavailable and orphaned, which no thread tool raises.

export type Outcome = "not_delivered" | "unknown" | "opened";

export type Op =
  | "send"
  | "interrupt"
  | "retract"
  | "answer"
  | "cancel_entity"
  | "close"
  | "rename"
  | "set_model"
  | "set_reasoning"
  | "create";

// Refused before any op changes anything: the target is not there, or the arguments are wrong.
const BEFORE_ANY = [
  "not_found",
  "session_not_found",
  "node_not_found",
  "alias_not_found",
  "closed",
  "invalid_type",
  "invalid_format",
  "invalid_value",
  "invalid_union",
  "unrecognized_keys",
  "too_small",
  "too_big",
  "ambiguous_target",
  "idempotency_conflict",
  "cursor_invalid",
  "cursor_stale",
  "caller_context_missing",
  // The account cannot reach that device: nothing is queued for it.
  "device_offline",
  "relay_requires_paid_plan",
  // The gateway store refuses these in a transaction it rolls back before writing anything.
  "already_answered",
  "answer_in_progress",
  "binding_conflict",
  "binding_inactive",
  "binding_mismatch",
  "stale_revision",
  "stale_token",
  // A gateway store a newer omo migrated is not opened: nothing is sent or changed.
  "gateway_schema_too_new",
];

// The thread tools refuse a call they could not admit before running it (`overloaded`); only a
// send may also be held back by a wake limit that keeps it queued.
const UNADMITTED = ["invalid_arguments", "overloaded"];

// Refused before that op changes anything, as omo raises them for it.
const BEFORE_OP: Readonly<Record<Op, readonly string[]>> = {
  send: [
    "invalid_arguments",
    "message_too_large",
    "not_steerable",
    "turn_conflict",
    "pair_loop_guard",
    "no_active_turn",
    "reply_target_mismatch",
    "chain_count_limit",
    "loop_detected",
    "queue_full",
    // This harness's: the running turn is not the one the send was made against.
    "expected_turn_mismatch",
  ],
  interrupt: [...UNADMITTED, "no_active_turn"],
  // omo has no retract: a receiver refuses one at admission, before anything is withdrawn.
  retract: UNADMITTED,
  // omo has no request answers: a receiver refuses one at admission, before anything is answered.
  answer: UNADMITTED,
  // omo has no entity cancel: a receiver refuses one at admission, before anything is stopped.
  cancel_entity: UNADMITTED,
  close: UNADMITTED,
  rename: [...UNADMITTED, "name_conflict"],
  // A level a model does not take is refused after the model was switched (and switched back).
  set_model: [...UNADMITTED, "model_not_found", "model_ambiguous"],
  // A level the model does not offer is refused before anything is set (the model is unchanged).
  set_reasoning: [...UNADMITTED, "thinking_level_unsupported"],
  // A create omo refuses as invalid_arguments may have opened its session (an alias it claims
  // after the open): it is unknown, as every create code but the checks before the open.
  create: [
    "message_too_large",
    "model_not_found",
    "model_ambiguous",
    "overloaded",
    "name_conflict",
  ],
};

// This harness's own refusals, raised before it asks omo anything.
const HARNESS_BEFORE = [
  // connect({ check_env }) refuses at the link before the call is written (lane/env-gate.ts), and
  // the env check's own refusals come before any op of the caller's reaches that machine.
  "env_mismatch",
  "env_not_listed",
  "rate_limited",
  "challenge_unknown",
  "env_check_unsupported",
  "env_relay",
  "env_reserved",
  "env_scrubbed",
  "env_missing",
  "no_transport",
  "program_missing",
  // A capability the harness lacks (driver-kit/capabilities.ts requireCapability): refused before the
  // call is admitted, so nothing was queued, opened or set.
  "fork_unsupported",
  // A create through thread tools naming writes (tools-create.ts): nothing was asked of omo.
  "writes_unsupported",
  "steer_unsupported",
  // A route that cannot withdraw a queued message (the thread tools): refused before asking.
  "retract_unsupported",
  // A route whose harness raises no requests here (the thread tools): refused before asking.
  "requests_unsupported",
  // A route whose harness reports no cancellable entity here (the thread tools): refused before asking.
  "entities_unsupported",
  "preset_unsupported",
  "reasoning_unsupported",
  // A host's ceiling (core/env-secrets/access.ts): the caller refuses against the far host's hello before
  // writing the call (link/ceiling.ts), and a host refuses at dispatch, before a thread folder
  // exists or before a turn is published, so nothing was opened, queued or set either way.
  "access_ceiling",
  "preset_ceiling",
  // The caller's thread tools were not passed, or lack the op: nothing was asked.
  "tools_missing",
  // A thread on a shared server surface a client given env may not reach: refused before asking.
  "env_not_shared",
  // A thread's runner already works it with other values for the handed names.
  "env_not_applied",
  "env_changed_while_running",
  // Refused at admission, before anything is asked of omo or a device: a value too short to
  // hide, one the marker could spell, data that would publish one, a terminal agent, and a
  // receiver whose skill predates the envelope (it rejects the call's arguments outright).
  "env_secret_duplicate",
  "secret_too_short_to_mask",
  "env_value_too_short",
  "env_in_marker",
  "env_in_arguments",
  "env_terminal",
  "env_unsupported",
  "device_skill_outdated",
  // The link's hello before the call failed (link/gate.ts): the call itself was never sent.
  "hello_failed",
  // Refused while the route to the device was chosen, before any call was written on it
  // (link/select.ts, link/line.ts, link/stdio.ts, link/providers.ts).
  "link_serve_missing",
  "no_pipe",
  "links_invalid",
  "link_version",
  "env_not_private",
  "workspace_scope",
  "identity_unbound",
  "session_only",
];

/** A refusal of a call that may have changed the thread: it says so, and is never made again. */
export const deliveryUnknown = (error: Refusal): Refusal => {
  const { error: body } = receiptFrom({ error: error.body }, undefined, { possible: {} });
  return new Refusal(body.code, body.message, body);
};

/** What omo's `code` means for `op`; one not listed for it is unknown. */
export const outcomeOfCode = (op: Op, code: string): Outcome => {
  if (op === "create" && code === "prompt_not_started") return "opened";
  return BEFORE_ANY.includes(code) || BEFORE_OP[op].includes(code) ? "not_delivered" : "unknown";
};

/**
 * What a refusal means for `op`. omo's own code (details.tool_code, kept on every refusal of the
 * thread tools and the relay) decides. A refusal without one is this harness's: its reason says
 * whether it was raised before omo was asked; a lost or unreadable answer is unknown. A device's
 * create says what it kept (core/create/create-key.ts `keptBy`): the thread it stored, or nothing.
 */
export const outcomeOf = (op: Op, error: Refusal): Outcome => {
  const said = outcomeSaid(op, error);
  // A create whose receiver names the thread it made failed after opening it, whatever the code.
  const opened = op === "create" && typeof error.body.details?.["thread"] === "string";
  return said === "not_delivered" && opened ? "unknown" : said;
};

const outcomeSaid = (op: Op, error: Refusal): Outcome => {
  const { code, details } = error.body;
  if (
    details?.["prior_effect"] === true ||
    details?.["reason"] === "delivery_unknown" ||
    details?.["reason"] === "fork_indeterminate"
  )
    return "unknown";
  const tool = details?.["tool_code"];
  if (typeof tool === "string") return outcomeOfCode(op, tool);
  // The receiver's own record that its fork was asked for outranks any absence of a thread.
  const stored = details?.["stored"];
  if (stored === null) return "not_delivered";
  if (typeof stored === "string") return "unknown";
  const reason = details?.["reason"];
  // A device whose launcher is missing says so after it stored the call (an older skill does):
  // only this machine's own missing program is a refusal before anything was asked.
  const launcher = reason === "program_missing" && details?.["answered_by"] === "device";
  if (typeof reason === "string" && HARNESS_BEFORE.includes(reason) && !launcher)
    return "not_delivered";
  // The pipe route says how far a lost call got (link/outcome.ts): a request line it never
  // wrote cannot have changed anything, whichever op it carried.
  const link = details?.["link"];
  if (code === "device_unavailable" && isRecord(link) && link["phase"] === "not_reached")
    return "not_delivered";
  if (code === "device_unavailable" || code === "harness_unavailable") return "unknown";
  return outcomeOfCode(op, code);
};
