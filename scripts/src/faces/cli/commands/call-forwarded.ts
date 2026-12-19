import { answered } from "./call.ts";

// Run only by a machine that forwards a call with its caller's env facts, so it is not listed.
export const usage = "";

export const run = (args: readonly string[]): Promise<boolean> => answered(args, "call-forwarded");
