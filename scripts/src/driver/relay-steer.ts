import type { SteerOffer } from "./contract.ts";
import { failureOf, type Turn } from "./relay-steps.ts";
import { isRecord } from "../core/files.ts";
import { outcomeOfCode } from "../device/omo-outcome.ts";

export type SteerPump = {
  /** Resolves once the steer being handed over, if any, has an answer. */
  readonly steering: () => Promise<void>;
  readonly steered: () => number;
  readonly finish: () => void;
  readonly cancel: () => void;
};

// A steer the session refused becomes the next turn. One whose answer never came back may have
// been taken, so it is never sent a second time: it counts as taken, with a notice saying so.
const deliverSteer = async (
  offer: SteerOffer,
  turn: Turn,
  signal: AbortSignal,
): Promise<boolean> => {
  const argv = ["remote", "send", turn.ref, offer.text, "--steer", "--no-wait", "--json"];
  const answer = await turn.run(argv, undefined, signal);
  const kind = isRecord(answer.json) ? answer.json["kind"] : undefined;
  // A waiting send that timed out was still delivered, so it is not offered again.
  const taken = answer.code === 0 && (kind === "ok" || kind === "timeout");
  // Only a steer omo did not take is queued as a turn of its own (omo-outcome.ts).
  const error = isRecord(answer.json) ? answer.json["error"] : undefined;
  const code = isRecord(error) && typeof error["code"] === "string" ? error["code"] : undefined;
  const refused =
    !taken &&
    kind === "error" &&
    code !== undefined &&
    outcomeOfCode("send", code) === "not_delivered";
  if (taken) offer.ack();
  else if (refused) offer.refuse();
  else {
    turn.io.emit({
      type: "notice",
      text: `steer delivery uncertain: ${failureOf(answer, "omo remote send")}`,
    });
    offer.unknown();
  }
  return !refused;
};

// Steers go to the session the moment they arrive, beside the sessions read, which may be slow.
// Once the turn has ended an offer is refused, so the core runs it as the next turn.
export const steerPump = (turn: Turn): SteerPump => {
  let steering = Promise.resolve();
  let steered = 0;
  let done = false;
  const controller = new AbortController();
  void (async () => {
    for await (const offer of turn.io.steers) {
      if (done) {
        offer.refuse();
        continue;
      }
      steering = deliverSteer(offer, turn, controller.signal).then((taken) => {
        if (taken) steered += 1;
      });
      await steering;
    }
  })();
  return {
    steering: () => steering,
    cancel: () => controller.abort(),
    steered: () => steered,
    finish: () => {
      done = true;
    },
  };
};
