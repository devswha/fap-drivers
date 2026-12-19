// The persisted first header and the in-memory context must agree across
// interruptions, including the runner's early marker and RPC admission.
let phase = "queued";
let stored = true;
let context = true;
let dispatched = false;
export function launch() {
  if (phase === "queued") phase = "starting";
}
export function send() {
  if (phase !== "starting") return;
  dispatched = true;
  phase = "running";
}
export function interrupt() {
  if (phase === "ended") return;
  if (phase === "running") {
    stored = false;
    context = false;
  }
  phase = "ended";
}
export function next() {
  if (phase === "ended") phase = "queued";
}
export const pendingUntilSent = () => phase !== "ended" || (stored === !dispatched && context === !dispatched);
