// One send and a bounded sequence of wakeups before a final wait result.
// The terminal may retain the last status even if the process was lost.
let phase = "waiting";
let checkIns = 0;
let sends = 1;
let aborted = false;
let lost = false;
let malformed = false;
let ready = false;
let outcome = "none";
export function wake() {
  if (phase !== "waiting" || checkIns === 2) return;
  checkIns += 1;
}
export function abort() {
  if (phase !== "settled") aborted = true;
}
export function done() {
  if (phase !== "waiting") return;
  ready = true;
  phase = "received";
}
export function staleIdle() {
  if (phase !== "waiting") return;
  ready = true;
  lost = true;
  phase = "received";
}
export function unknownReason() {
  if (phase !== "waiting") return;
  ready = true;
  malformed = true;
  phase = "received";
}
export function unconfirmed() {
  if (phase === "waiting") phase = "received";
}
export function diagnose() {
  if (phase === "received" && !ready && !aborted) phase = "diagnosing";
}
export function settle() {
  if (phase !== "received" && phase !== "diagnosing") return;
  outcome = aborted ? "interrupted" : ready && !malformed && !lost ? "success" : "error";
  phase = "settled";
}
export const confirmed = () => outcome !== "success" || (ready && !lost && !malformed && !aborted);
export const interruptWins = () => phase !== "settled" || aborted === (outcome === "interrupted");
export const noReplay = () => sends === 1 && (phase !== "waiting" || outcome === "none");
