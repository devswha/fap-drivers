import type { Check, Report } from "../handover/report.ts";

export const MAX_VALID_MS = 7 * 86_400_000;

export type Refused =
  | "not_delivered"
  | "nothing_ran"
  | "check_failed"
  | "input_changed"
  | "check_expired";

export type Verdict =
  | { readonly verdict: "accepted" }
  | { readonly verdict: Refused; readonly command?: string };

// Cheapest and most telling first: a failed check outranks one that ran nothing, which outranks
// one run on an older input, which outranks one that has only aged out.
const refusalOf = (check: Check, now: number, inputHash: string): Refused | undefined => {
  if (check.exit_code !== 0 || check.failed > 0) return "check_failed";
  if (check.ran === 0) return "nothing_ran";
  if (check.input_hash !== inputHash) return "input_changed";
  const until = Date.parse(check.valid_until);
  // No check stays valid longer than MAX_VALID_MS: a far-future valid_until is no promise.
  if (Number.isNaN(until) || until < now || until - now > MAX_VALID_MS) return "check_expired";
  return undefined;
};

/**
 * The only place a worker's report becomes done. `now` (epoch milliseconds) and the input hash
 * as it is at this moment are the caller's, so a test drives time and change without waiting.
 */
export const laneAccept = (report: Report, now: number, currentInputHash: string): Verdict => {
  if (report.status !== "delivered") return { verdict: "not_delivered" };
  if (report.commands.length === 0) return { verdict: "nothing_ran" };
  for (const check of report.commands) {
    const refused = refusalOf(check, now, currentInputHash);
    if (refused !== undefined) return { verdict: refused, command: check.command };
  }
  return { verdict: "accepted" };
};
