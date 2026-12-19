import { LEVELS, PRESETS } from "../../driver-kit/capabilities.ts";
import { CorruptStateError, isRecord, type Json } from "../disk/files.ts";
import { ThreadId, TurnId } from "../primitives/ids.ts";
import { storedOrigin } from "../thread-store/origin.ts";
import { requestsSetting } from "../thread-store/request-setting.ts";
import type { ThreadView } from "./views.ts";
import { assertNever } from "../primitives/result.ts";

type Kind = "text" | "number" | "flag" | "json";
type Optional = { readonly optional: Shape };
type Fields = { readonly [key: string]: Shape | Optional };
type Shape = Kind | readonly string[] | { readonly list: Shape } | { readonly fields: Fields };

type Needed<F> = {
  readonly [K in keyof F as F[K] extends Optional ? never : K]: Out<F[K]>;
};
type Maybe<F> = {
  readonly [K in keyof F as F[K] extends Optional ? K : never]?: F[K] extends {
    readonly optional: infer O;
  }
    ? Out<O>
    : never;
};
export type Out<S> = S extends "text"
  ? string
  : S extends "number"
    ? number
    : S extends "flag"
      ? boolean
      : S extends "json"
        ? unknown
        : S extends readonly (infer E)[]
          ? E
          : S extends { readonly list: infer L }
            ? readonly Out<L>[]
            : S extends { readonly fields: infer F }
              ? Needed<F> & Maybe<F>
              : never;

const isOptional = (field: Shape | Optional): field is Optional =>
  typeof field === "object" && "optional" in field;

const isChoice = (shape: Shape): shape is readonly string[] => Array.isArray(shape);

const isKind = (shape: Shape): shape is Kind => typeof shape === "string";

const fits = (kind: Kind, value: unknown): boolean => {
  switch (kind) {
    case "text":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "flag":
      return typeof value === "boolean";
    case "json":
      return true;
    default:
      return assertNever(kind);
  }
};

const check = (shape: Shape, value: unknown): boolean => {
  if (isKind(shape)) return fits(shape, value);
  if (isChoice(shape)) return typeof value === "string" && shape.includes(value);
  if ("list" in shape)
    return Array.isArray(value) && value.every((item) => check(shape.list, item));
  if (!isRecord(value)) return false;
  return Object.entries(shape.fields).every(([key, field]) =>
    isOptional(field)
      ? value[key] === undefined || check(field.optional, value[key])
      : check(field, value[key]),
  );
};

export const conforms = <S extends Shape>(shape: S, value: unknown): value is Out<S> =>
  check(shape, value);

export const opt = <S extends Shape>(shape: S) => ({ optional: shape }) as const;

export const STATUS = [
  "success",
  "error",
  "canceled",
  "interrupted",
  "lost",
  "queued",
  "running",
] as const;
const USAGE = {
  fields: {
    input_tokens: "number",
    output_tokens: "number",
    thinking_tokens: "number",
    cache_read_tokens: "number",
    total_tokens: "number",
  },
} as const;
const CHECK = {
  fields: {
    id: "text",
    exit_code: "number",
    input_hash: "text",
    output_hash: "text",
    artifact_hash: "text",
    reused: "flag",
    ran_at: "text",
    error: opt("text"),
  },
} as const;
export const TURN = {
  fields: {
    turn_id: "text",
    status: STATUS,
    remote_result_path: "text",
    remote_events_path: "text",
    summary: opt("text"),
    response: opt("text"),
    error: opt("text"),
    error_kind: opt("text"),
    next_action: opt("text"),
    structured_output: opt("json"),
    structured_error: opt("text"),
    usage: opt(USAGE),
    duration_seconds: opt("number"),
    failures: opt({ fields: { count: "number", since_last_edit: "number" } }),
    checks: opt({ list: CHECK }),
  },
} as const;
export const THREAD = {
  fields: {
    thread: "text",
    name: "text",
    alias: opt("text"),
    harness: "text",
    surface: opt("text"),
    status: ["running", "idle", "archived"],
    cwd: "text",
    model: "text",
    reasoning: opt(LEVELS),
    permission_preset: PRESETS,
    requests: opt("json"),
    parent_thread: opt("text"),
    subagent: opt({
      fields: {
        parent_thread: "text",
        parent_turn_id: "text",
        native_id: "text",
        tool_call_id: opt("text"),
      },
    }),
    handed_skills: "number",
    skills: opt({ list: "text" }),
    default_skills: opt({ list: "text" }),
    preamble: opt("text"),
    memory_dirs: { list: "text" },
    session_id: opt("text"),
    terminal_ref: opt({
      fields: {
        provider: "text",
        terminal_id: "text",
        instance_id: "text",
        ownership: ["owned", "borrowed"] as const,
      },
    }),
    turns: "number",
    queued: "number",
    last_turn: opt(TURN),
    created_at: "text",
    updated_at: "text",
  },
} as const;
/** A first local receipt uses the same thread schema, with local paths and branded ids. */
export const firstView = (first: Json): ThreadView => {
  const value = first["thread"];
  const { remote_result_path, remote_events_path, ...fields } = TURN.fields;
  const last = {
    fields: { ...fields, result_path: remote_result_path, events_path: remote_events_path },
  };
  const shape = { fields: { ...THREAD.fields, last_turn: opt(last), origin: opt("json") } };
  if (!conforms(shape, value))
    throw new CorruptStateError("idempotency record", "has no thread view");
  const { thread, last_turn, origin: rawOrigin, requests: rawRequests, ...rest } = value;
  const origin = storedOrigin(rawOrigin, "idempotency record");
  const requests = requestsSetting(rawRequests);
  return {
    ...rest,
    thread: ThreadId(thread),
    ...(requests === undefined ? {} : { requests }),
    ...(origin === undefined ? {} : { origin }),
    ...(last_turn === undefined
      ? {}
      : { last_turn: { ...last_turn, turn_id: TurnId(last_turn.turn_id) } }),
  };
};
