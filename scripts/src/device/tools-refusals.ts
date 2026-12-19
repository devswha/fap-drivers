import type { CreateInput } from "../core/create/create-params.ts";
import { Refusal } from "../core/primitives/result.ts";

// What a create through the caller's thread tools cannot take, since omo, not this machine, keeps
// that thread: refused before a pointer is written.
export const refuseForTools = (input: CreateInput): void => {
  if (input.fork_from !== undefined) {
    throw new Refusal("unsupported", "The omo harness does not support fork.", {
      next_action: "Create a fresh thread and hand it the context in the prompt.",
      details: { harness: "omo", reason: "fork_unsupported" },
    });
  }
  // omo keeps the thread, so no record here can hold its writes against a rival create.
  if (input.writes !== undefined) {
    throw new Refusal(
      "unsupported",
      "An omo thread made through thread tools cannot hold writes.",
      {
        next_action: "Leave writes out, or connect without tools so this machine keeps the thread.",
        details: { harness: "omo", reason: "writes_unsupported" },
      },
    );
  }
};
