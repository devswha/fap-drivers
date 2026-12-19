// A first offer is queued, a sibling is unanswered and one write is in flight.
let phase = "open";
let scan = "running";
let write = "pending";
let queued = true;
let unanswered = true;
let failed = false;
export function scanDone() {
  if (scan === "running") scan = "done";
}
export function scanError() {
  if (scan !== "running") return;
  scan = "failed";
  failed = true;
}
export function writeDone() {
  if (write === "pending") write = "done";
}
export function writeError() {
  if (write !== "pending") return;
  write = "failed";
  failed = true;
}
export function close() {
  if (phase === "open") phase = "joining";
}
export function bellError() {
  if (phase !== "open") return;
  failed = true;
  phase = "rejected";
}
export function drain() {
  if (phase !== "joining" || scan === "running") return;
  if (scan === "failed") {
    phase = "rejected";
    return;
  }
  queued = false;
  phase = "writing";
}
export function finish() {
  if (phase !== "writing" || write === "pending") return;
  if (write !== "failed") unanswered = false;
  phase = failed ? "rejected" : "resolved";
}
const ended = () => phase === "rejected" || phase === "resolved";
export const joined = () => !ended() || (scan !== "running" && write !== "pending");
export const settled = () => !ended() || (!queued && !unanswered);
export const errorsVisible = () => !ended() || !failed || phase === "rejected";
