let phase = "running";
let listener = false;
let openAtExit = false;
export function firstReader() {
  if (phase !== "running") return;
  listener = true;
}
export function endStep() {
  if (phase !== "running") return;
  openAtExit = listener;
  phase = "disarming";
}
export function inboxClosed() {
  if (phase === "disarming") phase = "retiring";
}
export function inboxError() {
  if (phase !== "disarming") return;
  phase = "retiringAfterError";
}
export function closeControls() {
  if (phase !== "retiring" && phase !== "retiringAfterError") return;
  listener = false;
  phase = "ended";
}
export const noLateListener = () => phase !== "ended" || !listener;
export const noNewAcquisition = () => phase === "running" || openAtExit || !listener;
