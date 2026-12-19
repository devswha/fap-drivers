// One retry for a pre-execution capacity refusal. A command that ran is
// never retried, even when its output was cut or the process timed out.
let route = "none";
let phase = "start";
let retried = false;
let ran = false;
let cut = false;
let timed = false;
let cutNotice = false;
let timeNotice = false;
export function socket() {
  if (phase !== "start") return;
  route = "socket";
  phase = "attempt";
}
export function cli() {
  if (phase !== "start") return;
  route = "cli";
  phase = "attempt";
}
export function capacity() {
  if (phase === "attempt") phase = "refused";
}
export function startCommand() {
  if (phase !== "attempt") return;
  ran = true;
  phase = "running";
}
export function truncate() {
  if (phase === "running") cut = true;
}
export function timeout() {
  if (phase === "running") timed = true;
}
export function result() {
  if (phase !== "running") return;
  cutNotice = cut;
  timeNotice = timed;
  phase = "returned";
}
export function retry() {
  if (phase !== "refused" || retried) return;
  retried = true;
  phase = "attempt";
}
export const notices = () => phase !== "returned" || (cutNotice === cut && timeNotice === timed);
export const once = () => !ran || phase === "running" || phase === "returned";
