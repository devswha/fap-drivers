// Scanners may finish buffering after close starts. The runner drains only
// untaken work; consumers must stop before either bell is taken down.
let phase = "open";
let steer = "scanning";
let control = "scanning";
let late = false;
export function queueSteer() {
  if (steer === "scanning") steer = "queued";
}
export function queueControl() {
  if (control === "scanning") control = "queued";
}
export function close() {
  if (phase === "open") phase = "closing";
}
export function takeSteer() {
  if (steer !== "queued") return;
  if (phase !== "open") late = true;
  steer = "taken";
}
export function takeControl() {
  if (control !== "queued") return;
  if (phase !== "open") late = true;
  control = "taken";
}
export function drain() {
  if (phase !== "closing" || steer === "scanning" || control === "scanning") return;
  if (steer === "queued") steer = "follow_up";
  if (control === "queued") control = "refused";
  phase = "closed";
}
export const noLateTake = () => !late;
export const noStrandedQueue = () => phase !== "closed" || (steer !== "queued" && control !== "queued");
