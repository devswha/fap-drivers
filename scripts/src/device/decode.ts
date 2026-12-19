import { isThreadId } from "../core/primitives/ids.ts";
import { nodeId } from "../core/thread-store/origin.ts";
import { LOCAL } from "./reach.ts";
import type { Json } from "../core/disk/files.ts";
import { conforms, opt, TURN, THREAD, STATUS, type Out } from "../core/views/view-codec.ts";
import { unavailable } from "./remote.ts";

const RECEIPT = {
  fields: {
    device: "text",
    thread: "text",
    turn_id: "text",
    delivery: ["new_turn", "steer", "follow_up", "uncertain"],
    remote_result_path: "text",
    remote_events_path: "text",
    watch_command: "text",
  },
} as const;
const PENDING = {
  fields: {
    thread: "text",
    delivery: ["steer"],
    status: ["pending"],
    remote_receipt_path: "text",
  },
} as const;
const ITEM = {
  fields: {
    seq: "number",
    turn_id: "text",
    role: ["user", "assistant", "tool"],
    content: "text",
    name: opt("text"),
  },
} as const;
const DEVICE = "text";
// A pending request as thread_read lists it (core/requests/request-log.ts).
const REQUEST = {
  fields: {
    request_id: "text",
    turn_id: "text",
    at: "text",
    request_kind: "text",
    approval_kind: opt("text"),
    title: "text",
    description: opt("text"),
    subject: opt("json"),
    options: opt({ list: "json" }),
    schema: opt("json"),
    url: opt("text"),
    blocking: "flag",
    deadline: opt("text"),
    fallback: opt("json"),
  },
} as const;

const SHAPES = {
  created: {
    fields: {
      device: DEVICE,
      thread: THREAD,
      prompt: opt(RECEIPT),
      skipped: opt({ list: { fields: { path: "text", reason: "text" } } }),
    },
  },
  read: {
    fields: {
      device: DEVICE,
      thread: THREAD,
      items: { list: ITEM },
      truncated: "flag",
      next_cursor: opt("text"),
      turn: opt(TURN),
      wait: opt({ fields: { waited_ms: "number", ended: "flag" } }),
      // A host from before requests answers none: it raises none.
      requests: opt({ list: REQUEST }),
    },
  },
  receipt: RECEIPT,
  pending: { fields: { device: DEVICE, ...PENDING.fields } },
  failed: { fields: { device: DEVICE, ...PENDING.fields, status: ["failed"], reason: "text" } },
  interrupted: {
    fields: {
      device: DEVICE,
      thread: "text",
      interrupted: "flag",
      turn_id: opt("text"),
      status: opt(STATUS),
    },
  },
  retracted: {
    fields: {
      device: DEVICE,
      thread: "text",
      turn_id: "text",
      retracted: "flag",
      reason: ["retracted", "too_late"],
      status: STATUS,
    },
  },
  closed: {
    fields: {
      device: DEVICE,
      thread: "text",
      closed: "flag",
      reason: ["closed", "already_closed", "turn_running"],
      canceled_turns: opt({ list: "text" }),
    },
  },
  updated: { fields: { device: DEVICE, thread: THREAD } },
  configured: {
    fields: { device: DEVICE, thread: "text", options: { list: "json" }, held: "json" },
  },
  entity_cancelled: {
    fields: {
      device: DEVICE,
      thread: "text",
      entity: ["tool_call", "terminal", "subagent"],
      entity_id: "text",
      cancelled: "flag",
    },
  },
  answered: {
    fields: { device: DEVICE, thread: "text", request_id: "text", outcome: ["answered"] },
  },
} as const;

type Shapes = typeof SHAPES;
export type DeviceThreadView = Out<typeof THREAD>;
/** A device create, its first message's receipt addressed as a send's is (`decodeSent`). */
export type DeviceCreated = Omit<Out<Shapes["created"]>, "prompt"> & {
  readonly prompt?: Out<Shapes["receipt"]> & { readonly address: string };
};
export type DeviceRead = Omit<Out<Shapes["read"]>, "requests"> & {
  readonly address: string;
  readonly requests: readonly Out<typeof REQUEST>[];
};
export type DeviceSent = (
  | Out<Shapes["receipt"]>
  | Out<Shapes["pending"]>
  | Out<Shapes["failed"]>
) & { readonly address: string };
export type DeviceInterrupted = Out<Shapes["interrupted"]>;
export type DeviceRetracted = Out<Shapes["retracted"]>;
export type DeviceClosed = Out<Shapes["closed"]>;
export type DeviceUpdated = Out<Shapes["updated"]>;

/** Types a device's answer as `name`, or reports the device as not answering in a known form. */
export const decodeAs = <N extends keyof Shapes>(
  name: N,
  device: string,
  answer: Json,
): Out<Shapes[N]> => {
  const shape: Shapes[N] = SHAPES[name];
  if (conforms(shape, answer)) return answer;
  throw unavailable(device, `answer is not a ${name} result: ${JSON.stringify(answer)}`);
};

/**
 * The device's own threads in a list answer. A row of another shape is a thread that device only
 * points to, which lives on a third machine and is left out.
 */
export const decodeThreads = (device: string, answer: Json): DeviceThreadView[] => {
  const rows = answer["threads"];
  if (Array.isArray(rows)) {
    return rows.filter((row: unknown): row is DeviceThreadView => conforms(THREAD, row));
  }
  throw unavailable(device, `answer is not a list result: ${JSON.stringify(answer)}`);
};

// The reach name is transport metadata. A qualified caller already selected the
// machine by its printed spelling; retain that qualifier and the confirmed whole ID.
const reachAddress = (device: string, thread: string, reported: unknown, qualifier?: string) => {
  if (!isThreadId(thread))
    throw unavailable(device, "Receiver did not identify its whole thread ID.");
  if (
    reported !== undefined &&
    (typeof reported !== "string" ||
      reported.indexOf("/") < 1 ||
      reported.slice(reported.indexOf("/") + 1) !== thread)
  )
    throw unavailable(device, "The returned address contradicts the thread ID.");
  return nodeId(qualifier && qualifier !== LOCAL ? qualifier : device, thread);
};
export const decodeRead = (device: string, answer: Json, qualifier?: string): DeviceRead => {
  const read = decodeAs("read", device, answer);
  return {
    ...read,
    requests: read.requests ?? [],
    address: reachAddress(device, read.thread.thread, answer["address"], qualifier),
  };
};
export const decodeSent = (device: string, answer: Json, qualifier?: string): DeviceSent => {
  const sent =
    conforms(SHAPES.pending, answer) || conforms(SHAPES.failed, answer)
      ? answer
      : decodeAs("receipt", device, answer);
  return { ...sent, address: reachAddress(device, sent.thread, answer["address"], qualifier) };
};
