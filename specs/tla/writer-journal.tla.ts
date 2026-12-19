// A spill precedes the parent reading the marker. Only a crash leaves recovery work.
let writer = "starting";
let pipe = true;
let observed = false;
let journal = false;
let killed = false;
let read = false;
let uncommitted = false;
export function spill() {
  if (writer !== "starting") return;
  journal = true;
  uncommitted = true;
  writer = "waiting";
}
export function marker() {
  if (writer === "waiting" && pipe) observed = true;
}
export function parentGone() {
  if (writer !== "exited") pipe = false;
}
export function gracefulExit() {
  if (writer !== "waiting" || pipe) return;
  uncommitted = false;
  journal = false;
  writer = "exited";
}
export function kill() {
  if (writer !== "waiting" || !observed || !pipe) return;
  writer = "exited";
  killed = true;
}
export function recover() {
  if (writer !== "exited") return;
  if (journal) {
    journal = false;
    uncommitted = false;
  }
  read = true;
}
export const held = () => !pipe || writer !== "exited" || killed;
export const crashEvidence = () => !killed || read || journal;
export const rolledBack = () => !read || (!journal && !uncommitted);
