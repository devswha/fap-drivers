import { CorruptStateError, type Json, isRecord } from "../core/disk/files.ts";
import { decodeAs, decodeSent } from "./decode.ts";
import { monitorFor, toolWarning } from "./tools-calls.ts";
import { deliveryOf, toolViewOf, type ToolsReceipt, type ToolsUpdated } from "./tools-port.ts";

export const sentPolicy = {
  op: "thread_send",
  reach: decodeSent,
  tools: (first: Json): ToolsReceipt => {
    const { thread, device } = first;
    if (typeof thread !== "string" || typeof device !== "string")
      throw new CorruptStateError("forwarded key", "has no tools receipt");
    const address = thread.includes("/") ? thread : `${device}/${thread}`;
    return {
      address,
      transport: "tools",
      thread,
      device,
      monitor: monitorFor(address),
      ...deliveryOf(first),
      ...toolWarning(first),
    };
  },
};

// The thread tools refuse every retract before asking (tools-route.ts), so no key is kept for one.
export const retractPolicy = {
  op: "thread_retract",
  reach: (device: string, first: Json) => decodeAs("retracted", device, first),
  tools: (): never => {
    throw new CorruptStateError("forwarded key", "holds a retract the thread tools never answer");
  },
};

export const updatePolicy = (op: string) => ({
  op,
  reach: (device: string, first: Json) => decodeAs("updated", device, first),
  tools: (first: Json): ToolsUpdated => {
    const view = first["thread"];
    const device = first["device"];
    if (
      !isRecord(view) ||
      typeof view["thread"] !== "string" ||
      typeof view["name"] !== "string" ||
      typeof device !== "string"
    )
      throw new CorruptStateError("forwarded key", "has no tools view");
    return {
      transport: "tools",
      device,
      thread: toolViewOf(first, { thread: view["thread"], name: view["name"], device }),
      ...toolWarning(first),
    };
  },
});
