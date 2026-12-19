import { Refusal } from "../core/result.ts";
import { deliveryUnknown } from "../device/omo-outcome.ts";
import type { Output, Transport } from "../device/reach.ts";
import type { Exit } from "./pipe.ts";

// How far a call to another machine got before it failed, the one fact that decides whether it
// may be sent again. `not_reached`: it cannot have run, because on the pipe route its request
// line was never fully written (the pipe could not open, hello failed, or the pipe ended first),
// and on the per-call route (exec) the reach's own words prove it never started the command.
// `unanswered`: it was sent and no whole answer came back before the pipe ended, its deadline
// passed or the reach died, so it may have run. Both answer device_unavailable with
// `details.link`; a read that is unanswered on a pipe is sent once more on a fresh pipe, a write
// never is (omo-outcome.ts reads the phase). A link that was closed answers every later call
// `not_reached` with reason `link_closed`, on every route.

export type Phase = "not_reached" | "unanswered";

/**
 * The route a call failed on: this machine (local), one command per call (exec), or one pipe for
 * every call (pipe).
 */
export type LinkRoute = "local" | "exec" | "pipe";

type Reason =
  | "hello_failed"
  | "old_skill"
  | "aborted"
  | "link_closed"
  | "cursor_unknown"
  | "delivery_unknown";

const MESSAGES: Readonly<Record<Reason | Phase, (device: string) => string>> = {
  not_reached: (device) => `${device} was not reached: the call was not sent.`,
  unanswered: (device) => `${device} did not answer the call.`,
  hello_failed: (device) => `${device} did not answer the link's hello.`,
  old_skill: (device) => `The skill on ${device} predates the pipe route.`,
  aborted: (device) => `The call to ${device} was stopped.`,
  link_closed: (device) => `The link to ${device} is closed.`,
  cursor_unknown: (device) =>
    `The subscription on ${device} ended before it learned where it started.`,
  delivery_unknown: (device) => `${device} did not answer the call.`,
};

/**
 * A call a route could not complete, saying how far it got and, when known, why. A call refused
 * before any route was chosen for it (`route` null) names none.
 */
export const linkFailure = (
  device: string,
  phase: Phase,
  reason?: Reason,
  output?: string,
  route: LinkRoute | null = "pipe",
): Refusal =>
  new Refusal("device_unavailable", MESSAGES[reason ?? phase](device), {
    next_action: `Check the machine with devices(), and install the skill there: device("${device}").install().`,
    details: {
      device,
      link: route === null ? { phase } : { phase, route },
      ...(reason === undefined ? {} : { reason }),
      ...(output === undefined || output.trim() === ""
        ? {}
        : { output: output.trim().slice(-400) }),
    },
  });

/** A subscription refused before it began: its first `next()` rejects with `refusal`. */
export const refusedStream = (refusal: Refusal): AsyncIterableIterator<never> => {
  const iterator: AsyncIterableIterator<never> = {
    next: () => Promise.reject(refusal),
    [Symbol.asyncIterator]: () => iterator,
  };
  return iterator;
};

/** A write that was sent and never answered: it is not made again, and its delivery is unknown. */
export const unansweredWrite = (device: string): Refusal =>
  deliveryUnknown(linkFailure(device, "unanswered"));

// What proves a reach never started the command it carried: its own report, with nothing on
// stdout, of a session it never opened. ssh exits 255 then, as a command it ran may too, so only
// its words from before a session count; herdr-core refuses a machine it does not know instead of
// running anything there (device/machine-probe.ts reads the same words).
const NEVER_STARTED: Readonly<Record<Transport, RegExp>> = {
  ssh: /^(ssh: connect to host \S+ port \d+: |ssh: Could not resolve hostname \S+: |Host key verification failed\.$|kex_exchange_identification: |\S+@\S+: Permission denied \([\w,-]+\)\.$)/m,
  hc: /^\{"error":\{.*"kind":"machine_unknown"|^hc: no machine named /m,
};

/** A reach of the per-call route that brought no answer back, saying how far it provably got. */
export const reachLost = (transport: Transport, device: string, output: Output): Refusal => {
  const neverStarted =
    (transport !== "ssh" || output.exit_code === 255) &&
    output.stdout.trim() === "" &&
    NEVER_STARTED[transport].test(output.stderr);
  const phase = neverStarted ? "not_reached" : "unanswered";
  return linkFailure(device, phase, undefined, `${output.stdout}${output.stderr}`, "exec");
};

/**
 * A process that ended before its hello as a skill without the link does: usage, exit code 2. The
 * usage may follow other lines on the same stderr, ssh's own warnings among them.
 */
export const isOldSkill = (exit: Exit): boolean =>
  exit.code === 2 && exit.stdout_bytes === 0 && /^usage:/m.test(exit.stderr);
