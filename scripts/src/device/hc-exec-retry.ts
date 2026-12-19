import { systemClock, type Clock } from "../core/primitives/clock.ts";
import { isHcExecCap, linkFailure, reachLost } from "../link/outcome.ts";
import type { Output, RemoteCommand } from "./reach.ts";

const RETRIES = 3;
const FIRST_DELAY_MS = 50;

type Timing = { readonly clock: Clock; readonly random: () => number };

/** Only a refused slot proves it is safe to send the same command again. */
export const retryHcExec = async (
  command: RemoteCommand,
  attempt: (command: RemoteCommand) => Promise<Output>,
  { clock, random }: Timing = { clock: systemClock, random: Math.random },
): Promise<Output> => {
  const { device, signal, timeout_s } = command;
  const deadline = clock.now() + timeout_s * 1000;
  const aborted = () => linkFailure(device, "not_reached", "aborted", undefined, "exec");
  if (signal?.aborted === true) throw aborted();
  let output = await attempt(command);
  for (let tried = 0; isHcExecCap(output); tried += 1) {
    if (tried === RETRIES) throw reachLost("hc", device, output);
    const delay = FIRST_DELAY_MS * 2 ** tried * (0.5 + random() * 0.5);
    if (signal?.aborted) throw aborted();
    if (clock.now() + delay >= deadline) throw reachLost("hc", device, output);
    await clock.after(delay, signal);
    if (signal?.aborted) throw aborted();
    const remaining = deadline - clock.now();
    if (remaining <= 0) throw reachLost("hc", device, output);
    output = await attempt({ ...command, timeout_s: Math.min(timeout_s, remaining / 1000) });
  }
  return output;
};
