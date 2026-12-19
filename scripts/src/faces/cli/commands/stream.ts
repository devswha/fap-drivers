import { host, option } from "../../../../sdk.ts";
import { reported } from "../io.ts";
import { events, poll, pollMany } from "../stream.ts";

// Run only by a caller of this protocol, never by hand, so it is not listed.
export const usage = "";

/** Single streams carry a selector flag; poll-many takes its selectors on stdin. */
export const run = async ([mode, ...args]: readonly string[]): Promise<boolean> => {
  if (mode === "poll-many") {
    await pollMany(args);
    return true;
  }
  const [thread, ...flags] = args;
  if (thread === undefined || (mode !== "events" && mode !== "poll")) return false;
  await reported(async () => {
    const selector = host.selector(option(flags, "--protocol"), option(flags, "--selector"));
    const byId = selector === "exact";
    await (mode === "events" ? events(thread, flags, byId) : poll(thread, flags, byId));
  });
  return true;
};
