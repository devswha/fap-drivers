import { host, option } from "../../../../sdk.ts";
import { reported } from "../io.ts";
import { events, poll } from "../stream.ts";

// Run only by a caller of this protocol, never by hand, so it is not listed.
export const usage = "";

/** `cli.ts stream <events|poll> <thread> --protocol <n> --selector exact|bare`. */
export const run = async ([mode, thread, ...flags]: readonly string[]): Promise<boolean> => {
  if (thread === undefined || (mode !== "events" && mode !== "poll")) return false;
  await reported(async () => {
    const selector = host.selector(option(flags, "--protocol"), option(flags, "--selector"));
    const byId = selector === "exact";
    await (mode === "events" ? events(thread, flags, byId) : poll(thread, flags, byId));
  });
  return true;
};
