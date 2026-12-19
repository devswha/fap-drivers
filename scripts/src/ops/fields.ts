import { s } from "../../vendor/surface/index.ts";
import type { ContentBlock } from "../core/content.ts";
import {
  checks,
  client,
  mcp_servers,
  mcp_values,
  handover,
  json_schema,
  memory,
  origin,
  parent,
  session,
  system_prompt,
  writes,
} from "./create-fields.ts";
import { entityFields } from "./entity-fields.ts";
import { answerFields, requests } from "./request-fields.ts";
import {
  config_id,
  config_value,
  create_config,
  method_id,
  page_cursor,
  session_id,
} from "./agent-fields.ts";
import { MAX_BYTES } from "../core/transcript.ts";
import type { Vocabulary } from "../core/vocabulary.ts";
import { LEVELS, PRESETS } from "../driver/capabilities.ts";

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

export const message = s.string({ description: "The prompt of a turn; or pass content." });
export const content = s.json<readonly ContentBlock[]>({
  type: "array",
  items: { type: "object" },
  description:
    "Content blocks instead of text: text, image, audio, resource_link, resource. A block is at most 5 MiB decoded, the message 20 MiB.",
});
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
export const limit = s.number({ description: "How many newest items, 1 to 200. Default 60." });
export const view = s.enum(["messages", "full"], {
  description: "Default: messages, a tool item as one line naming it; full keeps it whole.",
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

export const prompt = s.string({
  description: "First message, or pass content; without either the thread waits.",
});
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

export const vocabulary = s.json<Vocabulary>({
  type: "integer",
  enum: [1, 2],
  description:
    "2: the turn's lifecycle and the entity vocabulary instead of today's kinds. Default: 1.",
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
  harnesses: s.object({ account: s.optional(account), refresh: s.optional(refresh) }),
  models: s.object({ harness, refresh: s.optional(refresh) }),
  thread_create: s.object({
    harness: s.optional(harness),
    prompt: s.optional(prompt),
    content: s.optional(content),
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
    requests: s.optional(requests),
    config: s.optional(create_config),
    session: s.optional(session),
    client: s.optional(client),
    mcp_servers: s.optional(mcp_servers),
    system_prompt: s.optional(system_prompt),
  }),
  thread_list: s.object({ all_scope: s.optional(all_scope), state: s.optional(state) }),
  thread_read: s.object({
    ...address,
    cursor: s.optional(cursor),
    max_bytes: s.optional(max_bytes),
    wait_ms: s.optional(wait_ms),
    limit: s.optional(limit),
    view: s.optional(view),
  }),
  thread_send: s.object({
    ...address,
    message: s.optional(message),
    content: s.optional(content),
    delivery: s.optional(delivery),
    expected_turn_id: s.optional(expected_turn_id),
    summary: s.optional(summary),
    idempotency_key: s.optional(idempotency_key),
    mcp_values: s.optional(mcp_values),
  }),
  thread_interrupt: s.object({ ...address, turn_id: s.optional(turn_id) }),
  request_answer: s.object({ ...address, ...answerFields }),
  thread_config_get: s.object({ ...address }),
  thread_config_set: s.object({ ...address, config_id, value: config_value }),
  sessions: s.object({
    harness,
    cwd: s.optional(cwd),
    cursor: s.optional(page_cursor),
    surface: s.optional(surface),
  }),
  session_delete: s.object({ harness, session_id, surface: s.optional(surface) }),
  account_login: s.object({
    harness,
    method_id: s.optional(method_id),
    surface: s.optional(surface),
  }),
  account_logout: s.object({ harness, surface: s.optional(surface) }),
  entity_cancel: s.object({ ...address, ...entityFields }),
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
    vocabulary: s.optional(vocabulary),
  }),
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

/**
 * The declared name a caller most likely meant by a name no input declares, as omo's thread contract
 * spells its synonyms (code-yeongyu/oh-my-openagent#15221, vocabulary): a refusal of the name says
 * the call with it renamed (`details.corrected_call`).
 */
export const CORRECTIONS: Readonly<Record<string, string>> = {
  thread_id: "thread",
  max_items: "limit",
  tail: "limit",
  last: "limit",
  count: "limit",
  limit_bytes: "max_bytes",
  bytes: "max_bytes",
  text: "message",
  mode: "delivery",
  title: "name",
  thinking: "reasoning",
  thinking_level: "reasoning",
};

/** What a refusal says a field must be, where callers already read words its schema does not give. */
export const REFUSALS: Readonly<Record<string, string>> = {
  state: STATES.join(", "),
  machines: "a list of strings",
  memory: '"auto" or { dirs }',
};
