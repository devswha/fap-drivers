import type { SteerOffer } from "./contract.ts";
import { sendStep, type Turn } from "./relay-steps.ts";
import { outcomeOfCode } from "../device/omo-outcome.ts";

export type SteerPump = {
  /** Resolves once the steer being handed over, if any, has an answer. */
  readonly steering: () => Promise<void>;
  readonly steered: () => number;
  readonly finish: () => void;
};

// A steer the session refused becomes the next turn. One whose answer never came back (a thrown
// transport, an answer omo gives after it may have taken it) may have been taken, so it is never
// sent a second time: it counts as taken, with a notice saying so.
const deliverSteer = async (offer: SteerOffer, turn: Turn): Promise<boolean> => {
  const key = `${turn.key}/steer/${offer.id}`;
  const answer = await sendStep(turn, "steer", key, offer.text, "steer").catch((error: unknown) => {
    if (error instanceof Error) return error;
    throw error;
  });
  if (!(answer instanceof Error) && answer.kind === "ok") {
    offer.ack();
    return true;
  }
  // Only a steer omo did not take is queued as a turn of its own (omo-outcome.ts).
  if (!(answer instanceof Error) && outcomeOfCode("send", answer.error.code) === "not_delivered") {
    offer.refuse();
    return false;
  }
  const said = answer instanceof Error ? answer.message : answer.error.message;
  turn.io.emit({ type: "notice", text: `steer delivery uncertain: ${said}` });
  offer.unknown();
  return true;
};

// Steers go to the session the moment they arrive, beside the sessions read, which may be slow.
// Once the turn has ended an offer is refused, so the core runs it as the next turn.
export const steerPump = (turn: Turn): SteerPump => {
  let steering = Promise.resolve();
  let steered = 0;
  let done = false;
  void (async () => {
    for await (const offer of turn.io.steers) {
      if (done) {
        offer.refuse();
        continue;
      }
      steering = deliverSteer(offer, turn).then((taken) => {
        if (taken) steered += 1;
      });
      await steering;
    }
  })();
  return {
    steering: () => steering,
    steered: () => steered,
    finish: () => {
      done = true;
    },
  };
};
