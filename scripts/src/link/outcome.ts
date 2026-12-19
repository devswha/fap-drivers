import { Refusal } from "../core/result.ts";
import { deliveryUnknown } from "../device/omo-outcome.ts";
import type { Exit } from "./pipe.ts";

// How far a call on the pipe route got before it failed, the one fact that decides whether it may
// be sent again. `not_reached`: its request line was never fully written (the pipe could not
// open, hello failed, or the pipe ended first), so it cannot have run. `unanswered`: it was
// written and no complete reply line came back before the pipe ended or its deadline passed, so
// it may have run. Both answer device_unavailable with `details.link`; a read that is unanswered
// is sent once more on a fresh pipe, a write never is (omo-outcome.ts reads the phase).

export type Phase = "not_reached" | "unanswered";

export type Reason =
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

/** A call the pipe route could not complete, saying how far it got and, when known, why. */
export const linkFailure = (
  device: string,
  phase: Phase,
  reason?: Reason,
  output?: string,
): Refusal =>
  new Refusal("device_unavailable", MESSAGES[reason ?? phase](device), {
    next_action: `Check the machine with devices(), and install the skill there: device("${device}").install().`,
    details: {
      device,
      link: { phase, route: "pipe" },
      ...(reason === undefined ? {} : { reason }),
      ...(output === undefined || output.trim() === ""
        ? {}
        : { output: output.trim().slice(-400) }),
    },
  });

/** A write that was sent and never answered: it is not made again, and its delivery is unknown. */
export const unansweredWrite = (device: string): Refusal =>
  deliveryUnknown(linkFailure(device, "unanswered"));

/** A process that ended before its hello as a skill without the link does: usage, exit code 2. */
export const isOldSkill = (exit: Exit): boolean =>
  exit.code === 2 && exit.stdout_bytes === 0 && /^usage:/.test(exit.stderr);
