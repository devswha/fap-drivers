import { answered } from "./call.ts";

// Run only by a machine that forwards a call in this protocol, never by hand, so it is not listed.
export const usage = "";

export const run = (args: readonly string[]): Promise<boolean> => answered(args, "forward");
