// The ACP fixture owns the release of a held runner. An exit observed before
// registration is sufficient for a passive check, never for this live barrier.
let runner = "held";
let observer = "starting";
let armed = false;
let action = "waiting";
let result = "pending";
export function earlyExit() {
  if (observer === "starting") runner = "gone";
}
export function register() {
  if (observer !== "starting") return;
  if (runner === "gone") {
    observer = "joined";
    result = "failed";
    return;
  }
  armed = true;
  observer = "ready";
}
export function registrationError() {
  if (observer !== "starting") return;
  observer = "joined";
  result = "failed";
}
export function signal() {
  if (observer !== "ready" || action !== "waiting") return;
  action = "sent";
  runner = "exiting";
}
export function actionError() {
  if (observer !== "ready" || action !== "waiting") return;
  action = "failed";
  observer = "closing";
}
export function cleanup() {
  if (observer !== "closing") return;
  observer = "joined";
  result = "failed";
}
export function exit() {
  if (runner === "exiting") runner = "gone";
}
export function observed() {
  if (runner !== "gone" || observer !== "ready") return;
  observer = "joined";
  result = "passed";
}
export const ordered = () => action === "waiting" || armed;
export const joined = () => result === "pending" || observer === "joined";
export const liveBarrier = () => result !== "passed" || (action === "sent" && runner === "gone");
