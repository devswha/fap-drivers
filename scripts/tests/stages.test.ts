import { expect, test } from "bun:test";
import { StageOverrun, stages } from "./support/stages.ts";
import { virtualClock } from "./support/virtual-clock.ts";

// The awaits of a test's flow are stages held to a budget (support/stages.ts; two-turns.ts runs
// every await through one): a stage that runs past it fails the flow, naming the stage and the time
// of every stage before it, and is told to stop. Time is a clock the test moves.

test("a stage that runs past its budget fails naming it, with the time every stage before it took", async () => {
  const clock = virtualClock();
  const { stage } = stages(1_000, clock.clock);
  await stage("create", () => Promise.resolve("made"));
  const holding = stage("held", () => clock.clock.after(300));
  await clock.advance(300);
  await holding;
  let stopped = false;
  const stalled = stage(
    "quiet",
    (signal) =>
      new Promise<void>(() => {
        signal.addEventListener("abort", () => {
          stopped = true;
        });
      }),
  ).catch((error: unknown) => error);

  await clock.advance(1_000);

  const error = await stalled;
  if (!(error instanceof StageOverrun)) throw error;
  expect({
    stage: error.stage,
    budget_ms: error.budget_ms,
    elapsed: error.elapsed,
    named: ["quiet", "create", "held", "300"].every((token) => error.message.includes(token)),
    stopped,
  }).toEqual({
    stage: "quiet",
    budget_ms: 1_000,
    elapsed: [
      { stage: "create", ms: 0 },
      { stage: "held", ms: 300 },
    ],
    named: true,
    stopped: true,
  });
});
