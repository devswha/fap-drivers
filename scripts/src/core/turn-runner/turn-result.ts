import type { Conversation, TurnOutcome } from "../../driver-kit/contract.ts";
import type { Narrator } from "../events/narrate.ts";
import { now } from "../disk/files.ts";
import type { Lifetime } from "./lifetime.ts";
import type { ThreadRecord } from "../thread-store/store.ts";
import { checkStructured } from "../content/structured.ts";
import type { FinalStatus, TurnRequest, TurnResult } from "../thread-store/turns.ts";

// What a turn's runner writes as its result once the harness answered.

export type TurnJob = {
  readonly lifetime: Lifetime;
  readonly conversation: Conversation;
  readonly record: ThreadRecord;
  readonly request: TurnRequest;
  readonly json_schema: unknown;
};

export type Ended = Omit<TurnOutcome, "status"> & { readonly status: FinalStatus };

export const prompted = (job: TurnJob): boolean =>
  job.json_schema !== undefined &&
  job.lifetime.driver.capabilities.structured_output === "prompted";

const structuredOf = (job: TurnJob, outcome: Ended): Partial<TurnResult> => {
  if (prompted(job) && outcome.status === "success") {
    const parsed = checkStructured(outcome.response, job.json_schema);
    return parsed.kind === "value"
      ? { structured_output: parsed.value }
      : { structured_error: parsed.error };
  }
  return outcome.structured_output === undefined
    ? {}
    : { structured_output: outcome.structured_output };
};

// A harness that reports no tool calls (a terminal surface) leaves its turns without failures:
// zero would claim a clean turn nobody observed.
const failuresOf = (job: TurnJob, narrator: Narrator): Partial<TurnResult> =>
  job.lifetime.driver.capabilities.tool_calls_unreported === true
    ? {}
    : { failures: narrator.failures() };

export const resultOf = (job: TurnJob, outcome: Ended, narrator: Narrator): TurnResult => ({
  turn_id: job.request.turn_id,
  status: outcome.status,
  ...(outcome.status === "interrupted" && outcome.undispatched && { undispatched: true }),
  response: outcome.response,
  ended_at: now(),
  ...structuredOf(job, outcome),
  ...(outcome.harness_status === undefined ? {} : { harness_status: outcome.harness_status }),
  ...(outcome.error === undefined ? {} : { error: outcome.error }),
  ...(outcome.error_kind === undefined ? {} : { error_kind: outcome.error_kind }),
  ...(outcome.next_action === undefined ? {} : { next_action: outcome.next_action }),
  ...(outcome.usage === undefined ? {} : { usage: outcome.usage }),
  ...(outcome.cost_usd === undefined ? {} : { cost_usd: outcome.cost_usd }),
  ...(outcome.duration_seconds === undefined ? {} : { duration_seconds: outcome.duration_seconds }),
  ...(outcome.exit_code === undefined ? {} : { exit_code: outcome.exit_code }),
  ...failuresOf(job, narrator),
});
