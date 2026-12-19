import { join } from "node:path";
import type { Verdict } from "./clause.ts";
import { capabilities, content, replay, updates, type TripCheck } from "./roundtrip-clauses.ts";
import { control, CONTROL_FAKE } from "./roundtrip-control.ts";
import { requests, requestScript } from "./roundtrip-requests.ts";
import { sdkClient } from "./roundtrip-sdk.ts";
import { openTrip, type TripOptions } from "./roundtrip-trip.ts";

/**
 * The round-trip clauses this kit runs, wire to face and back (plan 7.3). `coverage/acp.ts`
 * accepts a `face` verdict only for a clause listed here, so a clause is added with the check that
 * runs it. R08 (an editor) is P12.
 */
export const ROUNDTRIP_CLAUSES = [
  "R01-CAPS",
  "R02-UPDATES",
  "R03-CONTENT",
  "R04-REQUESTS",
  "R05-CONTROL",
  "R06-REPLAY",
  "R07-SDK-CLIENT",
] as const satisfies readonly `R${string}`[];
export type RoundTripClause = (typeof ROUNDTRIP_CLAUSES)[number];

const CHECKS: Readonly<Record<RoundTripClause, TripCheck>> = {
  "R01-CAPS": capabilities,
  "R02-UPDATES": updates,
  "R03-CONTENT": content,
  "R04-REQUESTS": requests,
  "R05-CONTROL": control,
  "R06-REPLAY": replay,
  "R07-SDK-CLIENT": sdkClient,
};

export type RoundTripOptions = Omit<TripOptions, "dir"> & {
  /** Each clause gets its own folder under this one. */
  readonly state_dir: string;
};

export type RoundTripResult = {
  readonly clause: RoundTripClause;
  readonly verdict: Verdict;
  readonly detail: string;
};

// R07 holds a plain conversation: a client of the stable schema need not take every unstable
// update the synthetic transcript plays, and the other clauses already carry those.
const tripOf = (clause: RoundTripClause, options: RoundTripOptions): TripOptions => ({
  ...options,
  dir: join(options.state_dir, clause),
  ...(clause === "R07-SDK-CLIENT" ? { transcript: { ...options.transcript, updates: [] } } : {}),
  // R05 plays a session whose options can be set, and no extra updates.
  ...(clause === "R05-CONTROL"
    ? { transcript: { ...options.transcript, updates: [] }, fake: CONTROL_FAKE }
    : {}),
  // R04 plays only its requests, so a reply is matched to the request that asked for it.
  ...(clause === "R04-REQUESTS"
    ? {
        transcript: { ...options.transcript, updates: [] },
        fake: { script: requestScript(options.transcript.version) },
      }
    : {}),
});

/**
 * Runs every clause, each in its own folder with its own host and face, against the agent
 * stand-in and the transcript given. A clause that throws has failed, and so has one that leaves
 * a face or an agent process running behind it, whatever it judged.
 */
export const runRoundTrip = async (options: RoundTripOptions): Promise<RoundTripResult[]> => {
  const results: RoundTripResult[] = [];
  for (const clause of ROUNDTRIP_CLAUSES) {
    const tripOptions = tripOf(clause, options);
    const trip = openTrip(tripOptions);
    let judged: { readonly verdict: Verdict; readonly detail: string };
    try {
      judged = await CHECKS[clause](trip, tripOptions.transcript);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      judged = { verdict: "fail", detail: error.message };
    }
    const left = await trip.close();
    results.push(
      left !== undefined && judged.verdict !== "fail"
        ? { clause, verdict: "fail", detail: left }
        : { clause, ...judged },
    );
  }
  return results;
};
