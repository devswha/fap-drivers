import type { TurnOutcome } from "./contract.ts";
import { stepped } from "./relay-record.ts";
import { answerOrLost, type Answer } from "./relay-sdk.ts";
import type { Turn } from "./relay-steps.ts";

// An interrupt has its own call and deadline. One collection step (including a handed-off
// steer) continues across refusals, and the turn ends only after omo confirms the stop.

const INTERRUPT_MS = 8_000;

const late = (): Promise<Answer> =>
  new Promise((resolve) => {
    setTimeout(
      () =>
        resolve({
          kind: "error",
          error: { code: "timeout", message: "omo did not answer the interrupt in time" },
        }),
      INTERRUPT_MS,
    ).unref();
  });

// Each ask is its own recorded step under its own key: omo answers a repeated key with its first
// answer, and a second interrupt of one turn is a new ask.
const ask = (turn: Turn, attempt: number): Promise<Answer> => {
  const key = `${turn.key}/interrupt/${attempt}`;
  const call = answerOrLost(
    turn.relay.call("thread_interrupt", {
      thread: turn.target,
      all_scope: true,
      idempotency_key: key,
    }),
  );
  return stepped(turn.io, "interrupt", key, () => Promise.race([call, late()]));
};

export const withInterrupt = async <T>(
  turn: Turn,
  pending: Promise<T>,
): Promise<{ polled: T } | { stopped: TurnOutcome }> => {
  const step = pending.then((polled) => ({ polled }));
  for (let attempt = 1; ; attempt += 1) {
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
    const answer = await ask(turn, attempt);
    const stopped = answer.kind === "ok" ? answer.json["interrupted"] : undefined;
    if (stopped === true) {
      await turn.io.interruptAnswered({ interrupted: true });
      // The step's answer no longer matters; it is awaited only so no step outlives the turn.
      await Promise.allSettled([pending]);
      return { stopped: { status: "interrupted", response: "" } };
    }
    const error =
      answer.kind === "error"
        ? `interrupt: ${answer.error.message}`
        : stopped === false
          ? undefined
          : "interrupt: omo did not say the session stopped";
    await turn.io.interruptAnswered({
      interrupted: false,
      ...(error === undefined ? {} : { error }),
    });
  }
};
