let phase = "running";
let listener = false;
let inboxFailed = false;
export function firstReader() {
  listener = true;
}
export function endStep() {
  if (phase === "running") phase = "disarming";
}
export function inboxClosed() {
  if (phase === "disarming") phase = "retiring";
}
export function inboxError() {
  if (phase !== "disarming") return;
  inboxFailed = true;
  phase = "ended";
}
export function closeControls() {
  if (phase !== "retiring") return;
  listener = false;
  phase = "ended";
}
export const noLateListener = () => phase !== "ended" || !listener;
export const cleanupAfterFailure = () => !inboxFailed || phase !== "ended" || !listener;
