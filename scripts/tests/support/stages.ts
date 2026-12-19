import { systemClock, type Clock } from "../../src/core/primitives/clock.ts";

// The awaits of a test's flow as named stages, each timed and held to one budget. A stage that
// runs past it fails the flow with its name and the time every stage before it took, so a flow
// that stalls says where; the stage is told to stop. Nothing is retried, and the budget is the
// flow's own: the test's timeout stays as it is.

export type Elapsed = { readonly stage: string; readonly ms: number };

/** A stage that ran past its budget, and the time each stage before it took. */
export class StageOverrun extends Error {
  readonly stage: string;
  readonly budget_ms: number;
  readonly elapsed: readonly Elapsed[];

  constructor(stage: string, budget_ms: number, elapsed: readonly Elapsed[]) {
    const times = [...elapsed.map((each) => `${each.stage} ${each.ms} ms`), `${stage} over`];
    super(`stage ${stage} ran past its budget of ${budget_ms} ms; so far: ${times.join(", ")}`);
    this.name = "StageOverrun";
    this.stage = stage;
    this.budget_ms = budget_ms;
    this.elapsed = elapsed;
  }
}

/** The stages of one flow, each held to `budget_ms` on `clock`. */
export const stages = (budget_ms: number, clock: Clock = systemClock) => {
  const elapsed: Elapsed[] = [];
  /**
   * Runs `step` as the stage `name` and keeps its time. Past the budget the stage fails with every
   * time so far and aborts `step`'s signal; a failure `step` still comes to is reported, not lost.
   */
  const stage = async <T>(name: string, step: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const began = clock.now();
    const stop = new AbortController();
    const work = step(stop.signal);
    const late = clock.after(budget_ms, stop.signal).then(() => "late" as const);
    try {
      const outcome = await Promise.race([work.then((value) => ({ value })), late]);
      if (outcome === "late") {
        void work.catch((error: unknown) => {
          console.error(`stage ${name} failed after it ran past its budget:`, error);
        });
        throw new StageOverrun(name, budget_ms, [...elapsed]);
      }
      elapsed.push({ stage: name, ms: clock.now() - began });
      return outcome.value;
    } finally {
      stop.abort();
    }
  };
  return { stage };
};
