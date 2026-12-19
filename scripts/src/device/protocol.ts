import { Refusal } from "../core/primitives/result.ts";

// Protocol 4 peers did not carry env facts or the receiver-only receipt operation.
export const PROTOCOL = "5";
export const addressedOp = (op: string) =>
  [
    "thread_read",
    "thread_send",
    "thread_interrupt",
    "thread_retract",
    "request_answer",
    "entity_cancel",
    "thread_close",
    "thread_rename",
    "thread_set_model",
    "thread_set_reasoning",
  ].includes(op);
export const versionedOp = (op: string) =>
  addressedOp(op) || op === "thread_create" || op === "thread_receipt";
export const outdatedSkill = (device: string) =>
  new Refusal("unsupported", `The skill on ${device} does not speak thread protocol ${PROTOCOL}.`, {
    next_action: `Update the skill on both machines with device(name).install().`,
    details: { device, reason: "device_skill_outdated" },
  });
