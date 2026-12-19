import type { Schema } from "../../vendor/surface/index.ts";
import type { Json } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import type { ReadResult as Transcript } from "../core/calls/reading.ts";
import { encodeCursor } from "../core/events/transcript.ts";
import type { ThreadStatus } from "../core/views/views.ts";
import { CORRECTIONS, inputs } from "./fields.ts";
import { parseInput, type Parsed } from "./parse.ts";

// The read as omo's thread contract answers it (code-yeongyu/oh-my-openagent#15221, "Read answers
// messages by default"): the newest `limit` items, each with its `text`, `state` always, and
// `has_more` when older items stay unread. It is applied here, on the caller, to a read of this
// machine and to one a device answered alike, so a device whose skill predates it is never asked
// for a field it does not take.

const DEFAULT_LIMIT = 60;
const MAX_LIMIT = 200;

type InputOf<S> = S extends Schema<infer I> ? I : never;
export type ReadParams = Parsed<InputOf<typeof inputs.thread_read>>;
export type ReadView = Pick<ReadParams, "limit" | "view">;

type Entry = {
  readonly seq: number;
  readonly role: string;
  readonly content: string;
  readonly name?: string;
};

type Read = {
  readonly items: readonly Entry[];
  readonly truncated: boolean;
  readonly next_cursor?: string;
  readonly thread: { readonly status: ThreadStatus };
};

/** A read as this module answers it: `state`, items with `text`, and `has_more`. */
export type Viewed<R extends Read> = Omit<R, "items" | "truncated" | "next_cursor"> & {
  readonly state: ThreadStatus;
  readonly items: readonly (R["items"][number] & { readonly text: string })[];
  readonly has_more: boolean;
  readonly truncated: boolean;
  readonly next_cursor?: string;
};

/** A read of this machine's thread. */
export type ReadResult = Viewed<Transcript>;

// In the messages view a tool item's text is one line naming the tool; every other item's text is
// its content. The content itself stays as read, so a caller that reads it reads what it did.
const shown = <I extends Entry>(
  item: I,
  view: ReadView["view"],
): I & { readonly text: string } => ({
  ...item,
  text: item.role === "tool" && view !== "full" ? (item.name ?? "tool") : item.content,
});

export const viewRead = <R extends Read>(read: R, { limit, view }: ReadView): Viewed<R> => {
  const { items, next_cursor: _cursor, truncated: _truncated, ...rest } = read;
  const kept = items.slice(-(limit ?? DEFAULT_LIMIT));
  const first = kept[0];
  const has_more = first !== undefined && first.seq > 1;
  return {
    state: read.thread.status,
    ...rest,
    items: kept.map((item) => shown(item, view)),
    has_more,
    // Kept for callers that read it: the contract's has_more replaces it.
    truncated: has_more,
    ...(has_more ? { next_cursor: encodeCursor(first.seq) } : {}),
  };
};

/** The read's own parameters, without the view this module applies. */
export const readOnly = ({ limit: _limit, view: _view, ...read }: ReadParams) => read;

// A refused name the contract spells otherwise comes back as the call to make instead.
const corrected = (error: unknown, json: Json): unknown => {
  if (!(error instanceof Refusal) || error.body.code !== "invalid_arguments") return error;
  const unknown = error.body.details?.["unknown"];
  const accepted = error.body.details?.["accepted"];
  if (!Array.isArray(unknown) || !Array.isArray(accepted)) return error;
  const corrected_call = Object.fromEntries(
    Object.entries(json).flatMap(([key, value]): [string, unknown][] => {
      if (!unknown.includes(key)) return [[key, value]];
      const meant = CORRECTIONS[key];
      return meant !== undefined && accepted.includes(meant) && !(meant in json)
        ? [[meant, value]]
        : [];
    }),
  );
  return new Refusal("invalid_arguments", error.message, {
    next_action: `Call thread_read(${JSON.stringify(corrected_call)}).`,
    details: { ...error.body.details, corrected_call },
  });
};

/** thread_read's parameters, refused with the corrected call when a name is undeclared. */
export const parseRead = (json: Json): ReadParams => {
  let params: ReadParams;
  try {
    params = parseInput(inputs.thread_read, json);
  } catch (error) {
    throw corrected(error, json);
  }
  const { limit } = params;
  if (limit !== undefined && !(Number.isInteger(limit) && limit >= 1 && limit <= MAX_LIMIT)) {
    throw new Refusal("invalid_arguments", `limit must be an integer from 1 to ${MAX_LIMIT}.`);
  }
  return params;
};
