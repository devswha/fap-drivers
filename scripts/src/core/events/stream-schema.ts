import { s, type Infer, type JsonSchema } from "../../../vendor/surface/index.ts";
import type { EventBody } from "./events.ts";
import { FINAL } from "../thread-store/turns.ts";
import { KIND_SCHEMAS, type Fields, type Same } from "./vocabulary-schema.ts";

// What `events({ vocabulary: 2 })` yields, as one JSON Schema: each entity line with its envelope
// and `v: 2`, the turn's lifecycle lines, and `idle`. FAP publishes it as schema/events.json.

const LIFECYCLE = [
  s.object({ kind: s.enum(["turn_started"]), model: s.string() }),
  s.object({ kind: s.enum(["steered"]), steer_id: s.string() }),
  s.object({
    kind: s.enum(["turn_ended"]),
    status: s.enum(FINAL),
    response: s.string(),
    error: s.optional(s.string()),
  }),
] as const;

type Lifecycle = Infer<(typeof LIFECYCLE)[number]>;
type Stored = Extract<EventBody, { readonly kind: Lifecycle["kind"] }>;
const drift: Same<
  { readonly [K in Stored["kind"]]: Same<Fields<Stored, K>, Fields<Lifecycle, K>> }[Stored["kind"]],
  true
> = true;
const written = (body: Stored): Lifecycle => body;
export const LIFECYCLE_CHECKED = { drift, written } as const;

const ENVELOPE: JsonSchema = {
  seq: { type: "integer", minimum: 1, description: "The line's place in the thread's log." },
  turn_id: { type: "string", description: "The turn the line belongs to, such as t0001." },
  at: { type: "string", description: "When the host stored it, as an ISO 8601 time." },
};

const enveloped = (kind: JsonSchema, marked: boolean): JsonSchema => {
  const properties = typeof kind["properties"] === "object" ? kind["properties"] : {};
  const required = Array.isArray(kind["required"]) ? kind["required"] : [];
  return {
    ...kind,
    properties: { ...properties, ...ENVELOPE, ...(marked ? { v: { const: 2 } } : {}) },
    required: [...required, "seq", "turn_id", "at", ...(marked ? ["v"] : [])],
  };
};

export const streamSchema = (): JsonSchema => ({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "FAP event stream, vocabulary 2",
  description:
    "One value of events({ vocabulary: 2 }): an entity line marked v: 2, a turn lifecycle line, or idle. Generated from the reference host by scripts/tools/render-events-schema.ts.",
  oneOf: [
    ...KIND_SCHEMAS.map((kind) => enveloped(kind.json, true)),
    ...LIFECYCLE.map((kind) => enveloped(kind.json, false)),
    s.object({ kind: s.enum(["idle"]) }).json,
  ],
});
