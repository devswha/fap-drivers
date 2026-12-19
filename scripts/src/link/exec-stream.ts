import type { FollowOptions } from "../core/calls/follow.ts";
import { asText, isRecord } from "../core/disk/files.ts";
import { Refusal } from "../core/primitives/result.ts";
import type { Delivered } from "./link.ts";
import { linkFailure, type Phase } from "./outcome.ts";
import { redials } from "./redial.ts";

// How far a subscription's reach got when it was lost (outcome.ts `reachLost`), or nothing when
// the error is not the reach's: the host's own refusal ends the subscription as it is.
const lostPhase = (error: unknown): Phase | undefined => {
  const link = error instanceof Refusal ? error.body.details?.["link"] : undefined;
  if (!isRecord(link) || link["route"] !== "exec") return undefined;
  return link["phase"] === "not_reached" ? "not_reached" : "unanswered";
};

/** What a subscription on this route is dialled again with: its reader, its end and its pause. */
type Redial = {
  readonly device: string;
  readonly dial: (options: FollowOptions) => AsyncIterable<Delivered>;
  readonly signal: AbortSignal;
  /** Waits `ms` on the link's clock, or less once `signal` fires. */
  readonly pause: (ms: number) => Promise<void>;
  /** The link's clock, which says how long a redial stayed up. */
  readonly now: () => number;
};

// A subscription on this route: the device's reader (device/subscription.ts) dialled again after
// a loss by the rule of every route (redial.ts). A redial's own start is not handed
// over, since the consumer has its start already.
export async function* resumed(asked: FollowOptions, redial: Redial): AsyncGenerator<Delivered> {
  const resume = redials(asked, redial.now);
  let start: number | undefined;
  let handed: number | undefined;
  let options = asked;
  for (;;) {
    try {
      for await (const value of redial.dial(options)) {
        if (!resume.heard(value)) continue;
        if (value.kind === "cursor") {
          if (start !== undefined) continue;
          start = value.seq;
        }
        if (value.kind === "cursor" || "seq" in value) handed = value.seq;
        yield value;
      }
      return;
    } catch (error) {
      if (redial.signal.aborted) return;
      const phase = lostPhase(error);
      if (phase === undefined || !(error instanceof Refusal)) throw error;
      const next = resume.lost(handed ?? start, phase);
      if (next === "lost") throw error;
      if (next === "cursor_unknown") {
        const output = asText(error.body.details?.["output"]);
        throw linkFailure(redial.device, "unanswered", "cursor_unknown", output, "exec");
      }
      options = next.options;
      if (next.pause_ms > 0) await redial.pause(next.pause_ms);
      if (redial.signal.aborted) return;
    }
  }
}
