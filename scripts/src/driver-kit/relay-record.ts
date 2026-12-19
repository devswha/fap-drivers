import type { StepRecord, TurnIo } from "./contract.ts";
import type { Answer } from "./relay-sdk.ts";

// A relay step that may reach another machine runs as one recorded step: its idempotency key goes
// to the turn's record before the call and the SDK's typed answer after it (core/turn-runner/steps.ts). A
// recovery reads that record: no key means the call never left this runner, an answer is what
// the relay said, and a key alone is a call cut off on its way, which is asked again under the
// same key, so the relay answers the delivery it already took or takes it now, never twice.

export const stepped = async (
  io: TurnIo,
  step: string,
  key: string,
  call: () => Promise<Answer>,
  baseline: Baseline = {},
): Promise<Answer> => {
  await io.record({ phase: "intent", step, key, ...baseline });
  const answer = await call();
  await io.record({ phase: "answer", step, key, answer });
  return answer;
};

/** What a send knew of its session just before it: what tells its own item from earlier ones. */
export type Baseline = {
  /** The newest item's durable id, where omo names items (relay-recover.ts ITEM_FLOOR_SINCE). */
  readonly after?: string;
  /** How many user items of the newest tail already carried this send's text. */
  readonly matches?: number;
  /** The transcript source that tail came from. */
  readonly source?: string;
  /** The read the count came from; a later count is compared only over the same one. */
  readonly reach?: "window" | "messages";
};

export type Taken =
  | { readonly kind: "never" }
  | {
      readonly kind: "answered";
      readonly key: string;
      readonly answer: unknown;
      readonly baseline: Baseline;
    }
  | { readonly kind: "cut"; readonly key: string; readonly baseline: Baseline };

/** What the record says of the last `step` this turn took. */
export const takenOf = (steps: readonly StepRecord[], step: string): Taken => {
  const last = steps.findLast((each) => each.step === step && each.phase === "intent");
  if (last?.phase !== "intent") return { kind: "never" };
  const answered = steps.findLast(
    (each) => each.step === step && each.key === last.key && each.phase === "answer",
  );
  const { phase: _phase, step: _step, key, ...baseline } = last;
  return answered?.phase === "answer"
    ? { kind: "answered", key, answer: answered.answer, baseline }
    : { kind: "cut", key, baseline };
};
