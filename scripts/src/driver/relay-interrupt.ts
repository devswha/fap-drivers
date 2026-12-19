import type { TurnOutcome } from "./contract.ts";
import { failureOf, isOk, type Turn } from "./relay-steps.ts";
import { isRecord } from "../core/files.ts";

// Control has its own command and deadline. One collection step (including a handed-off
// steer) continues across refusals, and is canceled only after publishing a confirmed stop.
export const withInterrupt = async <T>(
  turn: Turn,
  pending: Promise<T>,
  cancel: () => void,
): Promise<{ polled: T } | { stopped: TurnOutcome }> => {
  const step = pending.then((polled) => ({ polled }));
  for (;;) {
    const signal = turn.io.interrupted;
    const interrupt = Promise.withResolvers<void>();
    const wake = () => interrupt.resolve();
    signal.addEventListener("abort", wake, { once: true });
    try {
      const result = signal.aborted ? undefined : await Promise.race([step, interrupt.promise]);
      if (result !== undefined) return result;
    } finally {
      signal.removeEventListener("abort", wake);
    }
    const answer = await turn.run(["remote", "interrupt", turn.ref, "--json"], 8_000);
    const stopped = isOk(answer) && isRecord(answer.json) ? answer.json["interrupted"] : undefined;
    if (stopped === true) {
      await turn.io.interruptAnswered({ interrupted: true });
      cancel();
      await Promise.allSettled([pending]);
      return { stopped: { status: "interrupted", response: "" } };
    }
    const error = !isOk(answer)
      ? `interrupt: ${failureOf(answer, "omo remote interrupt")}`
      : stopped === false
        ? undefined
        : "interrupt: omo did not say the session stopped";
    await turn.io.interruptAnswered({
      interrupted: false,
      ...(error === undefined ? {} : { error }),
    });
  }
};
