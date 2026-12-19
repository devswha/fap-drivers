// A parented queue can outlive a child. The first child just answered.
let child = "live";
let session = false;
let pending = false;
let fresh = false;
let missed = false;
let repeated = false;
export function remember() {
  if (child === "live") session = true;
}
export function replace() {
  if (child === "live") child = "stopped";
}
export function launch() {
  if (child !== "stopped") return;
  child = "ready";
  fresh = !session;
  pending = !session;
}
export function interruptBeforeSend() {
  if (child === "ready") child = "retry";
}
export function send() {
  if (child === "stopped" || child === "done") return;
  if (fresh && !pending) missed = true;
  if (!fresh && pending) repeated = true;
  pending = false;
  fresh = false;
  child = child === "answered" ? "done" : "answered";
}
export const freshGetsContext = () => !missed;
export const noDuplicate = () => !repeated;
