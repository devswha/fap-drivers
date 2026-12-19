// Prompt admission -> history read -> ownership verification -> transport.
// The bridge may see an abort while either RPC is outstanding. Model two
// prompts to check isolation across a carried first-message header.
let phase = "framing";
let next = false;
let aborted = false;
let sent = false;
let stopping = false;
let stops = 0;
let header = true;
let delivered = false;
let crossed = false;
export function newline() {
  if (phase === "framing") phase = "reading";
}
export function read() {
  if (phase !== "reading") return;
  phase = aborted ? "draining" : "verifying";
}
export function verify() {
  if (phase !== "verifying") return;
  if (aborted) {
    phase = "draining";
    return;
  }
  if (aborted || header === delivered) crossed = true;
  delivered = true;
  sent = true;
  phase = "running";
}
export function abort() {
  if (phase === "framing" || phase === "ended" || aborted) return;
  aborted = true;
  if (phase === "running") {
    stops += 1;
    stopping = true;
  }
}
export function stopped() {
  stopping = false;
}
let checkedIn = false;
export function waitAgain() {
  if (phase === "running") checkedIn = true;
}
export function answered() {
  if (phase === "running") phase = "draining";
}
let diagnosing = false;
export function inspectFailure() {
  if (phase === "draining" && sent && !stopping && !aborted) diagnosing = true;
}
export function diagnosed() {
  diagnosing = false;
}
export function finish() {
  if (phase !== "draining" || stopping || diagnosing) return;
  if (sent) header = false;
  phase = "ended";
}
export function retry() {
  if (phase !== "ended" || next) return;
  next = true;
  checkedIn = false;
  sent = false;
  aborted = false;
  stops = 0;
  phase = "framing";
}
export const dispatchBoundary = () => !crossed;
export const authorized = () => stops <= 1 && (stops === 0 || sent);
export const isolated = () =>
  phase !== "ended" || (!stopping && !diagnosing && header !== delivered);
export const noPartialTurn = () =>
  phase !== "framing" || (!sent && !aborted && stops === 0);
export const waitedAfterSend = () => !checkedIn || sent;
