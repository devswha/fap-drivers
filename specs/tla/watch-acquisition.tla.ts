// A caller subscribes to up to three paths before it can wait for a turn.
let phase = "opening";
let attempted = 0;
let acquired = 0;
let released = 0;
let fallback = false;
let failed = false;
let reported = false;
let waiting = 0;
let notice = false;
let late = false;
export function open() {
  if (phase !== "opening" || attempted === 3) return;
  attempted += 1;
  acquired += 1;
}
export function exhaust() {
  if (phase !== "opening" || attempted === 3) return;
  attempted += 1;
  fallback = true;
}
export function fail() {
  if (phase !== "opening" || attempted === 3) return;
  failed = true;
  phase = "closing";
}
export function wait() {
  if (phase !== "opening" || attempted !== 3) return;
  phase = "live";
  waiting = 1;
}
export function overlap() {
  if (phase === "live" && waiting === 1) waiting = 2;
}
export function rescan() {
  if (phase === "live" && waiting > 0) waiting -= 1;
}
export function poke() {
  if (phase === "notified" || (phase === "live" && waiting === 0)) {
    notice = true;
    phase = "credited";
    return;
  }
  if (phase !== "live" || waiting === 0) return;
  phase = "notified";
  late = true;
  waiting = 0;
}
// The canceled timer can finish after another notice, before the next wait.
export function oldTimer() {
  if (!late || (phase !== "notified" && phase !== "credited")) return;
  late = false;
}
export function rearm() {
  if (phase !== "notified" && phase !== "credited") return;
  if (notice) {
    notice = false;
    phase = "consumed";
  } else {
    waiting = 1;
    phase = "live";
  }
}
export function close() {
  if (phase !== "live" && phase !== "notified" && phase !== "consumed" && phase !== "credited") return;
  waiting = 0;
  phase = "closing";
}
export function dispose() {
  if (phase === "closing" && released < acquired) released += 1;
}
export function disposeFails() {
  if (phase !== "closing" || released === acquired) return;
  failed = true;
  released += 1;
}
export function finish() {
  if (phase !== "closing" || released !== acquired) return;
  phase = failed ? "rejected" : "closed";
}
export const drained = () =>
  (phase !== "closed" && phase !== "rejected") || (waiting === 0 && released === acquired);
export const retained = () =>
  phase !== "live" || (released === 0 && fallback === (acquired < attempted));
export const visible = () => !failed || phase !== "closed";
// A failed arm returns no group for the polling caller to close again.
export function report() {
  if (reported || (phase !== "closed" && phase !== "rejected")) return;
  reported = true;
}
export const singleOwner = () => !reported || released === acquired;
export const notified = () => phase !== "notified" || waiting === 0;
export const buffered = () => phase !== "credited" || notice;
