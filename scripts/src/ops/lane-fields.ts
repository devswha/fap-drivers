import { s } from "../../vendor/surface/index.ts";

// The inputs of the lane calls (ops/lane.ts): addressing a worker, judging its report, keeping a
// run's evidence and comparing environments without moving a value. fields.ts lists them after
// every thread call's, in this order.

const strings = s.array(s.string());

export const laneInputs = {
  lane_send: s.object({
    to: s.string({
      description: "The thread the message is for: id, name, alias or <device>/<id>.",
    }),
    task: s.string({ description: "The task id the message is about." }),
    attempt: s.integer({ description: "Which try at the task: 1 for the first." }),
    message: s.string({ description: "The text, sent after the address line and the rules." }),
    from: s.optional(
      s.string({ description: "Your seat. Default: the thread or session calling." }),
    ),
    reply: s.optional(s.string({ description: "Where answers go. Default: the same as from." })),
    dry_run: s.optional(s.boolean({ description: "Return the body; send and record nothing." })),
  }),
  lane_accept: s.object({
    report: s.json<Readonly<Record<string, unknown>>>({
      type: "object",
      description:
        "The worker's report, as REPORT_SCHEMA shapes it (a version 1 report reads as unknown).",
    }),
    input_hash: s.string({ description: "The head or tree as it is now." }),
    now: s.optional(s.string({ description: "ISO 8601 time to judge at. Default: now." })),
  }),
  lane_report: s.object({
    since_days: s.integer({ description: "How many days back to count.", minimum: 0 }),
  }),
  lane_keep: s.object({
    paths: s.array(s.string(), {
      description: "Files or folders to keep (a folder: every file under it).",
    }),
    dest: s.string({
      description: "A folder outside the run folder; the receipt is written there.",
    }),
  }),
  lane_clean: s.object({
    dir: s.string({ description: "The run folder to remove." }),
    receipt: s.string({ description: "The receipt.json lane_keep wrote." }),
  }),
  lane_env_check: s.object({
    names: s.array(s.string(), { description: "The environment names to compare." }),
  }),
  env_state: s.object({
    names: strings,
    caller: s.string({
      description: "Who asks, as its origin names it; each caller has its own bound.",
    }),
  }),
  env_challenge: s.object({
    names: strings,
    caller: s.string({
      description: "Who asks, as its origin names it; each caller has its own limit.",
    }),
  }),
  env_match: s.object({
    challenge: s.string({ description: "The challenge env_challenge answered." }),
    digests: s.json<Readonly<Record<string, unknown>>>({
      type: "object",
      description: "Per name, the caller's salted sha256 of its own value, or null.",
    }),
  }),
  lane_versions: s.object({
    spec_ref: s.optional(
      s.string({
        description:
          "The commit the spec describes, or the spec's line naming it (owner/repo@sha).",
      }),
    ),
  }),
  writes_handoff: s.object({
    resource: s.string({ description: "A resource a live thread writes, as its writes name it." }),
    to: s.string({ description: "The live thread that writes it from now on: id or name." }),
  }),
} as const;
