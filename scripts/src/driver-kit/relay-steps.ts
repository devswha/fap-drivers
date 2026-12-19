import type { TurnIo } from "./contract.ts";
import { stepped, type Baseline } from "./relay-record.ts";
import type { Answer, Relay } from "./relay-sdk.ts";
import { asText, isRecord, type Json } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import type { AccountDevice } from "../device/account-devices.ts";

// The steps of the omo driver, which drives sessions through the account relay with omo's thread
// SDK, plus the readers of what it answers. They live here because every file in src/drivers is
// loaded as a driver.

const parseDocument = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
};

const unavailable = (message: string, details: Readonly<Record<string, unknown>>): Refusal =>
  new Refusal("device_unavailable", message, {
    next_action: "Pass a device id from `omo remote devices` that is online.",
    details,
  });

/** A device id, or a name only one device carries, that is online now; its id. */
export const resolveDevice = (devices: readonly AccountDevice[], wanted: string): string => {
  const byId = devices.filter((device) => device.id === wanted);
  const found = byId.length > 0 ? byId : devices.filter((device) => device.name === wanted);
  const [device, ...more] = found;
  if (device === undefined) throw unavailable(`No device "${wanted}" on this account.`, {});
  if (more.length > 0) {
    const candidates = found.map((each) => each.id);
    throw unavailable(`More than one device is named "${wanted}".`, { candidates });
  }
  if (!device.online) throw unavailable(`Device "${wanted}" is offline.`, { device: device.id });
  return device.id;
};

/** This machine's own device on the relay, online now; its id. */
export const selfDevice = (devices: readonly AccountDevice[]): string => {
  const own = devices.find((device) => device.self);
  if (own?.online === true) return own.id;
  throw new Refusal(
    "device_unavailable",
    own === undefined
      ? "The relay lists no device for this machine."
      : "This machine is offline on the relay.",
    { next_action: "Check `omo remote status`; the device service may not be connected." },
  );
};

/** The session id in an address: a thread SDK row names a session on another device so. */
export const bareOf = (address: string): string => address.slice(address.lastIndexOf("/") + 1);

export type Row = { readonly state: string; readonly online: boolean };

/** The session's row in the thread SDK's listing, and whether its device is connected now. */
export const rowOf = (json: Json, ref: string, device: string): Row | undefined => {
  const listed = (key: string): Json[] => {
    const rows: unknown = json[key];
    return Array.isArray(rows) ? rows.filter(isRecord) : [];
  };
  const row = listed("threads").find(
    (each) =>
      bareOf(asText(each["thread"]) ?? "") === ref &&
      (each["device"] === undefined || each["device"] === device),
  );
  if (row === undefined) return undefined;
  const presence = listed("devices").find((each) => each["device"] === device);
  return { state: asText(row["state"]) ?? "", online: presence?.["online"] !== false };
};

type Item = { readonly id: string | undefined; readonly role: string; readonly text: string };

// An item's content is itself JSON: a list of parts for a message, a string for a notice.
const textOf = (content: unknown): string => {
  const parsed = typeof content === "string" ? parseDocument(content) : content;
  if (typeof parsed === "string") return parsed;
  if (!Array.isArray(parsed)) return typeof content === "string" ? content : "";
  return parsed
    .flatMap((part: unknown) =>
      isRecord(part) && part["type"] === "text" ? (asText(part["text"]) ?? []) : [],
    )
    .join("");
};

// An item's `seq` is its place inside the slice one read returned, never a place in the session,
// so nothing here reads it. Its `id` (omo's session entry id) is the same on every read.
const itemsOf = (json: Json): Item[] => {
  const raw: unknown = json["items"];
  return (Array.isArray(raw) ? raw : []).flatMap((item: unknown) =>
    isRecord(item)
      ? [
          {
            id: asText(item["id"]),
            role: asText(item["role"]) ?? "",
            text: textOf(item["content"]),
          },
        ]
      : [],
  );
};

/** True when the items hold one of this turn's own user items (one of `sent`). */
export const holds = (json: Json, sent: readonly string[]): boolean =>
  itemsOf(json).some((item) => item.role === "user" && sent.includes(item.text));

const matchesOf = (items: readonly Item[], sent: readonly string[]): number =>
  items.filter((item) => item.role === "user" && sent.includes(item.text)).length;

const sourceOf = (json: Json): string | undefined => asText(json["source"]);

/**
 * What a read just before a send knows of the session: with `floor` (omo names items durably),
 * the newest item's id; else how many user items of the newest tail carry the text, and which
 * transcript source that tail came from. A read without a cursor answers the newest items that
 * fit its budget, a tail whose start only moves forward while the session grows: an item can leave
 * a later tail, never enter it. So within one source, a later tail with MORE such items than this
 * one holds an item that arrived after it.
 */
export const baselineOf = (
  json: Json,
  sent: readonly string[],
  floor: boolean,
  reach: Reach = "window",
): Baseline => {
  const items = itemsOf(json);
  const source = sourceOf(json);
  if (floor) {
    const after = items.at(-1)?.id;
    if (after !== undefined) return { after };
  }
  return {
    matches: matchesOf(items, sent),
    ...(source === undefined ? {} : { source }),
    reach,
  };
};

/**
 * The text of the last assistant item after this turn's own user item, or undefined while the
 * read does not prove which item is the turn's own. After a floor the read holds only newer
 * items, all of them this turn's. Without one, the last user item carrying the text is this
 * turn's only when the tail holds more of them than the baseline did, from the same source, read
 * whole (`source_incomplete` unset): anything less, a revision or a source change included, may
 * be an earlier turn's message and answer, so nothing is answered. Both counts are over the same
 * range (readReach): omo's read window, or threads.messages from MESSAGES_SINCE.
 * Known gap: an identical message another sender delivers between the baseline and this send
 * raises the count too, and its answer can be taken for this turn's; only the durable item floor
 * closes that.
 */
export const answerOf = (
  json: Json,
  sent: readonly string[],
  baseline: Baseline,
): string | undefined => {
  const items = itemsOf(json);
  if (baseline.after === undefined) {
    if (baseline.matches === undefined) return undefined;
    if (json["source_incomplete"] === true || sourceOf(json) !== baseline.source) return undefined;
    if (matchesOf(items, sent) <= baseline.matches) return undefined;
  }
  const asked = items.findLastIndex((item) => item.role === "user" && sent.includes(item.text));
  if (asked === -1) return undefined;
  return items.slice(asked + 1).findLast((item) => item.role === "assistant" && item.text !== "")
    ?.text;
};

/** One turn's session, the texts this turn may have sent, and how its steps reach the relay. */
export type Turn = {
  readonly ref: string;
  /** The session as omo takes it, `<relay device>/<session>`: never a bare id (device/omo-hop.ts). */
  readonly target: string;
  readonly sent: readonly string[];
  readonly io: TurnIo;
  readonly relay: Relay;
  /** The turn's own prefix of every idempotency key its steps send. */
  readonly key: string;
  /** What the session held just before this turn's send (relay-record.ts Baseline). */
  readonly baseline: Baseline;
  /** How its reads reach the session (relay-recover.ts MESSAGES_SINCE). */
  readonly reach: Reach;
};

// A read after a floor pages forward by the last item's id (omo has no cursor for newer items);
// past this many pages the read is not whole and proves nothing.
const AFTER_PAGES = 20;

// A read without a cursor answers omo's window, the newest 60 entries (v5.1.83 reader.ts:36, :376), cut
// further by its byte budget; `truncated` then means only that the budget cut inside the window,
// and `next_cursor` pages the older part of it, never below its floor (v5.1.83 reader.ts:380, :385). A revision
// that moves past a cursor answers cursor_stale, and the read starts again.
const WINDOW_PAGES = 50;
const WINDOW_RESTARTS = 3;
const READ_BYTES = 1_048_576;

/**
 * Every entry of omo's read window, the newest page first and its older pages after it, as one
 * answer; a page read in part (`source_incomplete`) or from another source marks the whole so.
 * Entries older than the window are not in it: a turn longer than the window cannot be read here.
 */
export const readWindow = async (turn: Pick<Turn, "relay" | "target">): Promise<Answer> => {
  const base = { thread: turn.target, all_scope: true, max_bytes: READ_BYTES };
  for (let restart = 0; restart <= WINDOW_RESTARTS; restart += 1) {
    const first = await turn.relay.call("thread_read", base);
    if (first.kind === "error") return first;
    const items: unknown[] = [];
    let page = first.json;
    let incomplete = page["source_incomplete"] === true;
    let stale = false;
    for (let count = 0; ; count += 1) {
      const got: unknown = page["items"];
      items.unshift(...(Array.isArray(got) ? got : []));
      const cursor = asText(page["next_cursor"]);
      if (page["truncated"] !== true || cursor === undefined) {
        return {
          kind: "ok",
          json: {
            ...first.json,
            items,
            truncated: false,
            ...(incomplete ? { source_incomplete: true } : {}),
          },
        };
      }
      if (count + 1 >= WINDOW_PAGES) break;
      const older = await turn.relay.call("thread_read", { ...base, cursor });
      if (older.kind === "error") {
        if (older.error.code !== "cursor_stale") return older;
        stale = true;
        break;
      }
      page = older.json;
      if (page["source_incomplete"] === true || page["source"] !== first.json["source"]) {
        incomplete = true;
      }
    }
    if (!stale) break;
  }
  return {
    kind: "error",
    error: { code: "delivery_unknown", message: "omo's read window could not be read whole." },
  };
};

/**
 * threads.messages (from MESSAGES_SINCE): the newest messages within the byte budget. One that
 * omo cuts (`truncated`) is a size-limit error naming how many the session holds.
 */
export const readMessages = async (turn: Pick<Turn, "relay" | "target">): Promise<Answer> => {
  const read = await turn.relay.call("thread_messages", {
    thread: turn.target,
    all_scope: true,
    max_bytes: READ_BYTES,
  });
  if (read.kind === "error" || read.json["truncated"] !== true) return read;
  const total = read.json["total_items"];
  return {
    kind: "error",
    error: {
      code: "read_size_limit",
      message: `The session's ${typeof total === "number" ? total : "many"} messages do not fit omo's 1 MiB read; this turn's answer cannot be told from an earlier one.`,
    },
  };
};

/** How a turn's reads reach its session: omo's read window, or threads.messages. */
export type Reach = "window" | "messages";

/** One read of the session as this turn's reach takes it (the baseline before a send too). */
export const readReach = (turn: Pick<Turn, "relay" | "target" | "reach">): Promise<Answer> =>
  turn.reach === "messages" ? readMessages(turn) : readWindow(turn);

/**
 * Reads the session for this turn: after its floor, every newer item, page by page; without one,
 * as its reach reads (readReach). A page omo refuses (an unknown floor id) is the answer.
 */
export const readOwn = async (
  turn: Pick<Turn, "relay" | "target" | "baseline" | "reach">,
): Promise<Answer> => {
  const base = { thread: turn.target, all_scope: true };
  const { after } = turn.baseline;
  if (after === undefined) return readReach(turn);
  const items: unknown[] = [];
  let from = after;
  for (let page = 0; page < AFTER_PAGES; page += 1) {
    const read = await turn.relay.call("thread_read", { ...base, after: from });
    if (read.kind === "error") return read;
    const got: unknown = read.json["items"];
    const listed = Array.isArray(got) ? got : [];
    items.push(...listed);
    const last = itemsOf(read.json).at(-1)?.id;
    if (read.json["truncated"] !== true || last === undefined) {
      return { kind: "ok", json: { ...read.json, items } };
    }
    from = last;
  }
  return {
    kind: "error",
    error: { code: "delivery_unknown", message: "The session's newer items did not fit the read." },
  };
};

/** Sends `text` to the turn's session as one recorded step under `key`. */
export const sendStep = (
  turn: Pick<Turn, "io" | "relay" | "target" | "baseline">,
  step: string,
  key: string,
  text: string,
  delivery?: "steer",
): Promise<Answer> =>
  stepped(
    turn.io,
    step,
    key,
    () =>
      turn.relay.call("thread_send", {
        thread: turn.target,
        message: text,
        ...(delivery === undefined ? {} : { delivery }),
        idempotency_key: key,
        all_scope: true,
      }),
    delivery === undefined ? turn.baseline : {},
  );
