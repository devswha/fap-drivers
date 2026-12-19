import { Refusal } from "../core/primitives/result.ts";

// The last hop into omo (the caller's thread tools, omo's thread SDK, the omo CLI) names a thread
// as `<relay device>/<thread>` and nothing else: omo looks a bare id up on every device of the
// account, which is no machine the caller named. A thread create names no thread, and passes.

/** Refuses a call into omo whose thread names no device. */
export const scopedForOmo = (args: Readonly<Record<string, unknown>>): void => {
  const thread = args["thread"];
  if (typeof thread !== "string" || thread.includes("/")) return;
  throw new Refusal("invalid_arguments", `"${thread}" would reach omo without its device.`, {
    details: { reason: "unscoped_thread", thread },
  });
};
