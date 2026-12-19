// A callback write can overlap listener teardown. The final outcome ref follows it.
let phase = "active";
let first = "pending";
let last = "absent";
let stored = "none";
let teardown = "pending";
let stale = false;
export function persist() {
  if (first !== "pending") return;
  first = "saved";
  stored = "callback";
}
export function writeFails() {
  if (first === "pending") first = "failed";
}
export function complete() {
  if (phase !== "active") return;
  last = "pending";
  phase = "sealed";
}
export function endWithoutRef() {
  if (phase === "active") phase = "sealed";
}
export function saveFinal() {
  if (last !== "pending" || first === "pending") return;
  last = "saved";
  stored = "final";
}
export function close() {
  if (phase === "sealed" && teardown === "pending") teardown = "done";
}
export function closeFails() {
  if (phase === "sealed" && teardown === "pending") teardown = "failed";
}
export function release() {
  if (teardown === "pending" || phase !== "sealed") return;
  if (first === "pending" || last === "pending") return;
  phase = first === "failed" || teardown === "failed" ? "rejected" : "resolved";
}
const ended = () => phase === "rejected" || phase === "resolved";
export function successor() {
  if (ended()) stored = "successor";
}
export function retainedCallback() {
  if (phase !== "active") return;
  if (stored === "successor") stale = true;
}
export const joined = () => !ended() || (first !== "pending" && last !== "pending");
export const ordered = () => last !== "saved" || stored !== "callback";
export const fenced = () => !stale;
export const visible = () => phase !== "resolved" || (first !== "failed" && teardown !== "failed");
