// Scanners may finish buffering after close starts. The runner drains only
// untaken work; consumers must stop before either bell is taken down.
let phase = "open";
let steer = "scanning";
let control = "scanning";
let takenAtClose = 0;
const taken = () => (steer === "taken" ? 1 : 0) + (control === "taken" ? 1 : 0);
export function queueSteer() {
  if (steer === "scanning") steer = "queued";
}
export function queueControl() {
  if (control === "scanning") control = "queued";
}
export function close() {
  if (phase !== "open") return;
  takenAtClose = taken();
  phase = "closing";
}
export function takeSteer() {
  if (phase !== "open" || steer !== "queued") return;
  steer = "taken";
}
export function takeControl() {
  if (phase !== "open" || control !== "queued") return;
  control = "taken";
}
export function drain() {
  if (phase !== "closing" || steer === "scanning" || control === "scanning") return;
  if (steer === "queued") steer = "follow_up";
  if (control === "queued") control = "refused";
  phase = "closed";
}
export const noLateTake = () => phase === "open" || taken() === takenAtClose;
export const noStrandedQueue = () => phase !== "closed" || (steer !== "queued" && control !== "queued");
