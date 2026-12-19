// The core waits for process exit and stream drains before publishing either result.
let exited = false;
let drain = "pending";
let alive = true;
let peer = true;
let timer = false;
let result = "pending";
export function stop() {
  if (alive) timer = true;
}
export function exit() {
  exited = true;
}
export function copied() {
  if (drain === "pending") drain = "ok";
}
export function failed() {
  if (drain === "pending") drain = "failed";
}
export function publish() {
  if (!exited || drain === "pending" || result !== "pending") return;
  result = drain;
  if (result === "failed") return;
  alive = false;
  peer = false;
  timer = false;
}
export const noStaleChild = () => result === "pending" || (!alive && !peer && !timer);
export const keepFailure = () => result === "pending" || (exited && result === drain);
