import type { Settings } from "../core/env-secrets/env.ts";
import { refuseHandedToTools } from "../core/calls/handed.ts";
import { deviceLease } from "./caller-writers.ts";
import { asNumber, asText, asTexts, isRecord, now, type Json } from "../core/disk/files.ts";
import type { ReadParams } from "../core/calls/reading.ts";
import { cached, cachedRefusal, Refusal } from "../core/primitives/result.ts";
import { requireContent, requiredPrompt } from "../core/content/content.ts";
import type { SendParams } from "../core/calls/send.ts";
import { driver as omoDriver } from "../drivers/omo.ts";
import type { InterruptParams } from "../core/calls/stop.ts";
import type { CloseParams } from "../core/calls/close.ts";
import { retirePointer } from "./pointer-claims.ts";
import { refreshPointer, type ToolsPointer } from "./pointers.ts";
import {
  deliveryOf,
  toolItemOf,
  type ThreadTools,
  type ToolsClosed,
  type ToolsInterrupted,
  type ToolsMonitor,
  type ToolsRead,
  type ToolsReceipt,
} from "./tools-port.ts";

import { relayCall, type ToolsRoute } from "./relay-call.ts";
import { signed } from "../core/content/sender.ts";
export type { ToolsRoute } from "./relay-call.ts";

export const monitorFor = (target: string): ToolsMonitor => ({ type: "rpc", target });

const seen = (
  settings: Settings,
  pointer: ToolsPointer,
  state: ToolsPointer["state"],
): Promise<void> => refreshPointer(settings.stateDir, pointer, { state, last_seen: now() });

// A refusal attests contact at most, not the lifecycle of the requested thread.
export const callPointer = async (
  settings: Settings,
  route: ToolsRoute,
  op: keyof ThreadTools,
  args: Readonly<Record<string, unknown>>,
): Promise<Json> => {
  try {
    const answer = await relayCall(settings, route, op, args);
    const { pointer } = route;
    return pointer === undefined ? answer : cached(answer, () => seen(settings, pointer, "open"));
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    const { pointer } = route;
    if (
      !pointer ||
      error.body.details?.["reason"] === "identity_unbound" ||
      error.body.details?.["reason"] === "session_only"
    )
      throw error;
    const { code, message, next_action, details } = error.body;
    if (code !== "device_unavailable") {
      throw await cachedRefusal(error, () =>
        refreshPointer(settings.stateDir, pointer, { last_seen: now() }),
      );
    }
    throw new Refusal(code, message, {
      ...(next_action === undefined ? {} : { next_action }),
      details: { ...details, pointer: pointer.id, last_seen: pointer.last_seen },
    });
  }
};

export const toolWarning = (answer: Json) =>
  typeof answer["warning"] === "string" ? { warning: answer["warning"] } : {};

/**
 * The text omo's thread tools are sent: they take text, so a block omo does not take is refused,
 * and the rest is its text. Read before the call is made, so the refusal says nothing was sent.
 */
export const toolsMessage = (params: SendParams, here: boolean): string => {
  const prompt = requiredPrompt(params.message, params.content, params.attachments, here);
  requireContent(omoDriver(), prompt);
  return signed(params.sender, prompt).message;
};

export const sendWithTools = async (
  settings: Settings,
  route: ToolsRoute,
  params: SendParams,
  message: string,
): Promise<ToolsReceipt> => {
  // The thread tools take no environment, so what the caller handed over could not reach it.
  refuseHandedToTools(settings);
  const answer = await callPointer(settings, route, "thread_send", {
    thread: route.thread,
    message,
    ...(params.delivery === undefined ? {} : { delivery: params.delivery }),
    ...(params.expected_turn_id === undefined ? {} : { expected_turn_id: params.expected_turn_id }),
    ...(params.summary === undefined ? {} : { summary: params.summary }),
    ...(params.idempotency_key === undefined ? {} : { idempotency_key: params.idempotency_key }),
    ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
  });
  const address = asText(answer["address"]) ?? `${route.device}/${route.thread}`;
  return {
    address,
    ...toolWarning(answer),
    transport: "tools",
    thread: route.thread,
    device: route.device,
    monitor: monitorFor(address),
    ...deliveryOf(answer),
  };
};

export const readWithTools = async (
  settings: Settings,
  route: ToolsRoute,
  params: ReadParams,
): Promise<ToolsRead> => {
  const answer = await callPointer(settings, route, "thread_read", {
    thread: route.thread,
    ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
    ...(params.max_bytes === undefined ? {} : { max_bytes: params.max_bytes }),
    ...(params.wait_ms === undefined ? {} : { wait_ms: params.wait_ms }),
    ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
  });
  const rawItems = Array.isArray(answer["items"]) ? answer["items"] : [];
  const items = rawItems.flatMap((entry: unknown) => {
    const parsed = toolItemOf(entry);
    return parsed === undefined ? [] : [parsed];
  });
  const next_cursor = asText(answer["next_cursor"]);
  const rawWait = isRecord(answer["wait"]) ? answer["wait"] : undefined;
  const waited_ms = rawWait === undefined ? undefined : asNumber(rawWait["waited_ms"]);
  const ended =
    rawWait === undefined || typeof rawWait["ended"] !== "boolean" ? undefined : rawWait["ended"];
  const address = asText(answer["address"]) ?? `${route.device}/${route.thread}`;
  return {
    address,
    ...toolWarning(answer),
    transport: "tools",
    device: route.device,
    thread: route.thread,
    items,
    truncated: answer["truncated"] === true,
    ...(next_cursor === undefined ? {} : { next_cursor }),
    ...(rawWait === undefined
      ? {}
      : {
          wait: {
            ...(waited_ms === undefined ? {} : { waited_ms }),
            ...(ended === undefined ? {} : { ended }),
          },
        }),
  };
};

export const interruptWithTools = async (
  settings: Settings,
  route: ToolsRoute,
  params: InterruptParams,
): Promise<ToolsInterrupted> => {
  const answer = await callPointer(settings, route, "thread_interrupt", {
    thread: route.thread,
    ...(params.turn_id === undefined ? {} : { turn_id: params.turn_id }),
    ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
  });
  const turn_id = asText(answer["turn_id"]);
  const interrupted = answer["interrupted"];
  if (typeof interrupted !== "boolean")
    throw new Refusal(
      "harness_unavailable",
      "thread_interrupt did not report whether it stopped the turn.",
    );
  return {
    ...toolWarning(answer),
    transport: "tools",
    device: route.device,
    thread: route.thread,
    interrupted,
    ...(turn_id === undefined ? {} : { turn_id }),
  };
};

const CLOSE_REASONS = ["closed", "already_closed", "turn_running"] as const;

export const closeWithTools = async (
  settings: Settings,
  route: ToolsRoute,
  params: CloseParams,
): Promise<ToolsClosed> => {
  return deviceLease(settings, route.pointer?.device ?? route.device, () =>
    closeOwned(settings, route, params),
  );
};
// The thread tools themselves answered that the thread they were bound to is not there.
const absentFromTools = (error: unknown): boolean =>
  error instanceof Refusal &&
  error.body.code === "not_found" &&
  error.body.details?.["tool_code"] === "not_found";

const closeOwned = async (
  settings: Settings,
  route: ToolsRoute,
  params: CloseParams,
): Promise<ToolsClosed> => {
  const { pointer } = route;
  try {
    const answer = await callPointer(settings, route, "thread_close", {
      thread: route.thread,
      ...(params.force === undefined ? {} : { force: params.force }),
      ...(params.graceful === undefined ? {} : { graceful: params.graceful }),
      ...(params.wait_ms === undefined ? {} : { wait_ms: params.wait_ms }),
      ...(params.all_scope === undefined ? {} : { all_scope: params.all_scope }),
    });
    return await closedBy(settings, route, answer);
  } catch (error) {
    // A pointer's close is bound by whole ID: tools without that thread have it closed already.
    if (pointer === undefined || !absentFromTools(error)) throw error;
    const gone = { transport: "tools", device: route.device, thread: route.thread } as const;
    return cached<ToolsClosed>({ ...gone, closed: true, reason: "already_closed" }, () =>
      retirePointer(settings.stateDir, pointer),
    );
  }
};

const closedBy = async (
  settings: Settings,
  route: ToolsRoute,
  answer: Json,
): Promise<ToolsClosed> => {
  const { pointer } = route;
  const closed = answer["closed"];
  if (typeof closed !== "boolean")
    throw new Refusal(
      "harness_unavailable",
      "thread_close did not report whether it closed the thread.",
    );
  const reason =
    CLOSE_REASONS.find((candidate) => candidate === answer["reason"]) ??
    (closed ? "closed" : "turn_running");
  const canceled = asTexts(answer["canceled_turns"]);
  const receipt: ToolsClosed = {
    ...toolWarning(answer),
    transport: "tools",
    device: route.device,
    thread: route.thread,
    closed,
    reason,
    ...(canceled.length === 0 ? {} : { canceled_turns: canceled }),
  };
  return closed && pointer
    ? cached(receipt, () => retirePointer(settings.stateDir, pointer))
    : receipt;
};
