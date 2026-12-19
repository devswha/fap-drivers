import type { Capabilities } from "../../driver-kit/capabilities.ts";
import { headed, type Prompt } from "./content.ts";
import { Refusal } from "../primitives/result.ts";

// Who a message is from, for a harness whose sessions people read (capabilities.requires_sender):
// each message reaches it as `[sender] message`, signed once, where the call is placed.

type Needing = { readonly id: string; readonly capabilities: Capabilities };

const blank = (value: string | undefined): boolean => value === undefined || value.trim() === "";

/** Refuses a create or send whose sender is missing where required, or could forge the head. */
export const requireSender = (
  driver: Needing,
  sender: string | undefined,
  call: "create" | "send",
): void => {
  // A name that could close the bracket or start a new line would forge the head it is put in.
  if (sender !== undefined && /[\]\r\n]/.test(sender)) {
    throw new Refusal("invalid_arguments", "sender must be one line without ].", {
      details: { reason: "sender_invalid" },
    });
  }
  if (driver.capabilities.requires_sender !== true || !blank(sender)) return;
  throw new Refusal(
    "invalid_arguments",
    `The ${driver.id} harness needs sender on every ${call}.`,
    {
      next_action: `Pass sender to thread_${call}.`,
      details: { harness: driver.id, reason: "sender_required" },
    },
  );
};

/** The prompt as the harness receives it: `[sender] ` in front when a sender is named. */
export const signed = (sender: string | undefined, prompt: Prompt): Prompt => {
  if (sender === undefined || blank(sender)) return prompt;
  if (prompt.content !== undefined) return headed(`[${sender}]`, prompt);
  return { message: `[${sender}] ${prompt.message}` };
};
