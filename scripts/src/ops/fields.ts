import { s } from "../../vendor/surface/index.ts";
import type { CheckSpec } from "../core/check-spec.ts";
import type { Origin } from "../core/origin.ts";
import { MAX_BYTES } from "../core/transcript.ts";
import { LEVELS, PRESETS } from "../driver/capabilities.ts";
import type { Parent } from "../handover/context.ts";
import type { Memory } from "../handover/memory.ts";
import type { Handover } from "../handover/skills.ts";

// Every parameter of every call, declared once: one schema per field, and each call's input built
// from them. `parseInput` (parse.ts) is the only reader of an input, and the order of its fields
// is what it lists in an unknown-name refusal, the field it names first in a wrong-value refusal,
// and the key order of the parsed object, which is what travels to another machine. A field given
// as null is absent. A wrong value is refused as "<field> must be <what it takes>.", in words its
// schema gives ("a string", "one of auto, steer, follow_up") or, where callers already read other
// words, REFUSALS gives. A schema `default` is filled in when the field is absent; a default the call
// applies itself (a read's byte budget, a create's preset) is said in the field's description. An
// open object (install's input, a handover object) drops a name it does not declare; a schema that
// declares no fields is free-form JSON, handed back as given.

const STATES = ["running", "idle", "archived"] as const;
const strings = s.array(s.string());

export const thread = s.string({ description: "Id, name, alias, or <device>/<whole id>." });
export const all_scope = s.boolean({ description: "Reach every workspace's threads." });
export const idempotency_key = s.string({
  description: "A repeat with this key answers the first.",
});

export const message = s.string({ description: "The prompt of a turn." });
export const delivery = s.enum(["auto", "steer", "follow_up"], { description: "Default: auto." });
export const expected_turn_id = s.string({ description: "The running turn the message is for." });
export const summary = s.string({ description: "A short label the turn is shown with." });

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

export const turn_id = s.string({ description: "Stop only this turn, if it is running." });
export const queued_turn = s.string({
  description: "The queued turn to withdraw, as thread_send answered it.",
});
export const force = s.boolean({ description: "Stop the running turn and drop queued ones." });
export const graceful = s.boolean({ description: "Wait for the running turn to end." });

export const name = s.string({ description: "Unique among live threads." });
export const alias = s.string({ description: "A second name, unique among live threads." });
export const model = s.string({ description: "A model id, as models lists them." });
export const provider = s.string({ description: "Joins the model as provider/model." });
export const level = s.enum(LEVELS, { description: "A reasoning level the harness lists." });
export const scope = s.enum(["session", "turn"], { description: "Only session is honored." });

export const state = s.array(s.enum(STATES), { description: "Default: running and idle." });

export const harness = s.string({ description: "A harness id, as harnesses lists them." });
export const refresh = s.boolean({ description: "Ask the harness again, past the cache." });
export const account = s.boolean({ description: "Add each row's sign-in state." });

export const prompt = s.string({ description: "First message; without it the thread waits." });
export const cwd = s.string({ description: "A folder there. Default: the workspace." });
export const fork_from = s.string({
  description: "A thread of the harness to continue a copy of.",
});
export const surface = s.string({ description: "A surface id. Default: the first usable." });
export const reasoning = s.enum(LEVELS, { description: "Default: the harness's." });
export const permission_preset = s.enum(PRESETS, { description: "Default: full-access." });
export const skills = s.array(s.string(), { description: "Skills the first turn activates." });
export const add_dirs = s.array(s.string(), { description: "Extra folders, against cwd." });
export const extra_args = s.array(s.string(), { description: "Appended to the harness argv." });
export const handover = s.json<Handover>({
  anyOf: [
    s.enum(["all", "none"]).json,
    {
      type: "object",
      properties: { include: strings.json, exclude: strings.json, roots: strings.json },
    },
  ],
  description: "The skills handed over. Default: all.",
});
export const memory = s.json<Memory>({
  anyOf: [
    s.enum(["auto"]).json,
    { type: "object", properties: { dirs: { ...strings.json, default: [] } } },
  ],
  description: "The memory folders named. Default: auto.",
});
export const parent = s.json<Parent | "auto" | "none">({
  anyOf: [
    s.enum(["auto", "none"]).json,
    {
      type: "object",
      properties: {
        thread: s.string({ description: "The parent session's id." }).json,
        session_file: s.string().json,
        origin: s.string({ description: "The machine the parent runs on." }).json,
      },
      required: ["thread"],
    },
  ],
  description: "The session the child reads. Default: auto, the calling one.",
});
// Typed as what thread_create makes of it: it reads an origin with parseOrigin (core/origin.ts).
export const origin = s.json<Origin>({ type: "object", description: "Who creates the thread." });
export const json_schema = s.record(s.unknown(), { description: "What each answer satisfies." });
export const writes = s.array(s.string(), {
  description: "PR refs, branches or files no other live thread may write.",
});
// An open object, like a handover's: a name a check does not declare is dropped.
export const checks = s.json<readonly CheckSpec[]>({
  type: "array",
  items: {
    type: "object",
    properties: {
      id: s.string({ description: "Unique among the thread's checks." }).json,
      command: s.string({ description: "Run with /bin/sh -c." }).json,
      cwd: s.string({ description: "Against the thread's cwd. Default: it." }).json,
      inputs: s.array(s.string(), { description: "Files, folders or globs hashed before." }).json,
      artifacts: s.array(s.string(), { description: "Files, folders or globs hashed after." }).json,
      timeout_ms: s.integer({ description: "Default 600000, at most 3600000." }).json,
    },
    required: ["id", "command"],
  },
  description: "Commands the runner runs after every turn; receipts in turn.checks.",
});

export const machines = s.json<"all" | "local" | readonly string[]>({
  anyOf: [s.enum(["all", "local"]).json, strings.json],
  description: "all, local, or machine names. Default: all.",
});
export const include_archived = s.boolean({ description: "Also list archived threads." });
export const timeout_ms = s.number({ description: "Per machine. Default 20000." });

export const until_idle = s.boolean({ description: "End once no runner holds the thread." });
export const replay = s.boolean({ description: "Also yield the turns already ended." });
export const from_turn = s.string({ description: "Yield from this turn's start on." });
export const from_seq = s.integer({
  minimum: 0,
  description: "Yield every event from this seq on.",
});

export const ref = s.string({ description: "What to check out. Default: origin/main." });
export const shipped = s.string({
  description: "The whole commit id bundle carries; install checks out exactly it.",
});
export const bundle = s.string({
  description: "A base64 git bundle of shipped, for a machine whose git cannot reach GitHub.",
});

const address = { thread, all_scope: s.optional(all_scope) };
const keyed = { ...address, idempotency_key: s.optional(idempotency_key) };
const none = s.object({});

/** Each call's input, by call name; `events` is the input of the event stream. */
export const inputs = {
  harnesses: s.object({ account: s.optional(account) }),
  models: s.object({ harness, refresh: s.optional(refresh) }),
  thread_create: s.object({
    harness: s.optional(harness),
    prompt: s.optional(prompt),
    name: s.optional(name),
    alias: s.optional(alias),
    cwd: s.optional(cwd),
    model: s.optional(model),
    idempotency_key: s.optional(idempotency_key),
    fork_from: s.optional(fork_from),
    surface: s.optional(surface),
    reasoning: s.optional(reasoning),
    permission_preset: s.optional(permission_preset),
    skills: s.optional(skills),
    add_dirs: s.optional(add_dirs),
    extra_args: s.optional(extra_args),
    handover: s.optional(handover),
    memory: s.optional(memory),
    parent: s.optional(parent),
    origin: s.optional(origin),
    json_schema: s.optional(json_schema),
    writes: s.optional(writes),
    checks: s.optional(checks),
  }),
  thread_list: s.object({ all_scope: s.optional(all_scope), state: s.optional(state) }),
  thread_read: s.object({
    ...address,
    cursor: s.optional(cursor),
    max_bytes: s.optional(max_bytes),
    wait_ms: s.optional(wait_ms),
  }),
  thread_send: s.object({
    ...address,
    message,
    delivery: s.optional(delivery),
    expected_turn_id: s.optional(expected_turn_id),
    summary: s.optional(summary),
    idempotency_key: s.optional(idempotency_key),
  }),
  thread_interrupt: s.object({ ...address, turn_id: s.optional(turn_id) }),
  thread_retract: s.object({ ...keyed, turn_id: queued_turn }),
  thread_close: s.object({
    ...address,
    force: s.optional(force),
    graceful: s.optional(graceful),
    wait_ms: s.optional(wait_ms),
  }),
  thread_rename: s.object({ ...keyed, name: s.optional(name), alias: s.optional(alias) }),
  thread_set_model: s.object({ ...keyed, model, provider: s.optional(provider) }),
  thread_set_reasoning: s.object({ ...keyed, level, scope: s.optional(scope) }),
  // Free-form: another machine asks with { op, params, thread? } and the lookup reads it itself.
  thread_receipt: s.record(s.unknown(), { description: "The original keyed call." }),
  install: s.json<{ readonly ref?: string; readonly shipped?: string; readonly bundle?: string }>({
    type: "object",
    properties: { ref: ref.json, shipped: shipped.json, bundle: bundle.json },
  }),
  fleet_local: s.object({ include_archived: s.optional(include_archived) }),
  fleet: s.object({
    machines: s.optional(machines),
    include_archived: s.optional(include_archived),
    timeout_ms: s.optional(timeout_ms),
  }),
  devices: none,
  hello: none,
  events: s.object({
    ...address,
    until_idle: s.optional(until_idle),
    replay: s.optional(replay),
    from_turn: s.optional(from_turn),
    from_seq: s.optional(from_seq),
  }),
} as const;

/** What a refusal says a field must be, where callers already read words its schema does not give. */
export const REFUSALS: Readonly<Record<string, string>> = {
  state: STATES.join(", "),
  machines: "a list of strings",
  memory: '"auto" or { dirs }',
};
