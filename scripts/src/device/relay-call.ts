import { refuseHandedToTools } from "../core/calls/handed.ts";
import { refusalFromTool } from "./tools-answer.ts";
import type { Settings } from "../core/env-secrets/env.ts";
import { asText, isRecord, type Json } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import { isThreadId } from "../core/primitives/ids.ts";
import { bindsById, invokeTool, requireTools, threadIdOf, type ThreadTools } from "./tools-port.ts";
import type { ToolsPointer } from "./pointers.ts";
import { capture } from "./reach.ts";

export type ToolsRoute = {
  readonly kind: "omo-threads";
  readonly device: string;
  readonly thread: string;
  readonly pointer?: ToolsPointer;
  readonly byId: boolean;
};

// How long a client without thread tools waits for the relay CLI's read, as for its thread list.
const RELAY_READ_MS = 20_000;

const unbound = (turn: boolean) =>
  new Refusal(
    "unsupported",
    turn
      ? "This port cannot bind the requested turn."
      : "This port cannot bind the requested thread ID.",
    {
      details: { reason: turn ? "session_only" : "identity_unbound" },
      next_action: "Use a callById port that binds the receiver at dispatch.",
    },
  );

/** `signal`: the deadline of a read through the relay CLI, by default RELAY_READ_MS from its start. */
export const relayCall = async (
  settings: Settings,
  route: ToolsRoute,
  op: keyof ThreadTools,
  args: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<Json> => {
  const target = `${route.device}/${route.thread}`;
  const tools = settings.tools;
  const exact = route.byId;
  const bound = bindsById(tools);
  if (op !== "thread_read") refuseHandedToTools(settings);
  if (route.pointer && !tools) requireTools(tools);
  // A read changes nothing: one by the qualified address is bound by checking which thread answered.
  if (exact && (bound || (op === "thread_read" && tools !== undefined))) {
    const answer = bound
      ? await invokeTool(tools, "callById", {
          ...args,
          device: route.device,
          thread: route.thread,
          op,
        })
      : await invokeTool(tools, "thread_read", { ...args, thread: target });
    const row = isRecord(answer["thread"]) ? answer["thread"] : answer;
    if (
      [row["resolution"], answer["resolution"]].some(
        (value) => value === "name" || value === "alias" || value === "prefix",
      )
    )
      throw new Refusal(
        op === "thread_read" ? "not_found" : "device_unavailable",
        "The receiver resolved the request by a selector, not by ID.",
      );
    if (
      op === "thread_interrupt" &&
      args["turn_id"] !== undefined &&
      answer["interrupted"] === true &&
      answer["turn_id"] !== args["turn_id"]
    )
      throw new Refusal("device_unavailable", "The receiver did not confirm the requested turn.");
    const id = threadIdOf(answer);
    if (op === "thread_read" && id === undefined)
      throw new Refusal("not_found", "The read did not identify the answering thread.");
    if (
      (answer["device"] !== undefined && answer["device"] !== route.device) ||
      (row["device"] !== undefined && row["device"] !== route.device) ||
      (id !== undefined && id !== route.thread && id !== target)
    )
      throw new Refusal(
        "device_unavailable",
        "The bound receiver answered with another thread ID.",
      );
    return { ...answer, address: target };
  }
  if (!exact && bound && op !== "thread_read") {
    const named = await relayCall(settings, route, "thread_read", {
      thread: route.thread,
      all_scope: args["all_scope"] === true,
    });
    const address = asText(named["address"]);
    if (!address) throw unbound(false);
    return relayCall(
      settings,
      { ...route, thread: address.slice(address.indexOf("/") + 1), byId: true },
      op,
      args,
    );
  }
  if (op !== "thread_read")
    throw unbound(op === "thread_interrupt" && args["turn_id"] !== undefined);
  if (exact) throw unbound(false);
  let answer: Json;
  if (tools) answer = await invokeTool(tools, op, { ...args, thread: target });
  else {
    if (args["wait_ms"] !== undefined)
      throw new Refusal("unsupported", "The relay CLI cannot wait for this read.");
    const deadline = signal ?? AbortSignal.timeout(RELAY_READ_MS);
    const argv = [
      settings.bins["omo"] ?? "omo",
      "thread",
      "read",
      target,
      ...(typeof args["max_bytes"] === "number" ? ["--max-bytes", String(args["max_bytes"])] : []),
      ...(typeof args["cursor"] === "string" ? ["--cursor", args["cursor"]] : []),
      ...(args["all_scope"] === true ? ["--all-scope"] : []),
      "--json",
    ];
    const out = await capture(settings, argv, undefined, deadline);
    // Stopped at the deadline: whatever it printed is not an answer.
    if (deadline.aborted && out.exit_code !== 0)
      throw new Refusal("device_unavailable", "The relay did not answer the read in time.");
    let payload: unknown;
    try {
      payload = JSON.parse(out.stdout);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      throw new Refusal("device_unavailable", "The relay did not answer the read.");
    }
    if (isRecord(payload) && payload["kind"] === "error") throw refusalFromTool(op, payload);
    if (out.exit_code !== 0)
      throw new Refusal("device_unavailable", "The relay did not answer the read.");
    if (!isRecord(payload) || payload["kind"] !== "ok")
      throw new Refusal("not_found", "No matching relay session.");
    answer = payload;
  }
  const actual = threadIdOf(answer);
  const row = isRecord(answer["thread"]) ? answer["thread"] : answer;
  const address = actual?.includes("/")
    ? actual
    : `${asText(row["device"]) ?? asText(answer["device"]) ?? ""}/${actual ?? ""}`;
  const suffix = address.slice(address.indexOf("/") + 1);
  if (!isThreadId(suffix) || address !== `${route.device}/${suffix}`)
    throw new Refusal("not_found", "The relay did not identify the requested session.");
  return { ...answer, address };
};
