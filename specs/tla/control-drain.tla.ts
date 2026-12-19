// The caller may win an exclusive settlement while the scanner or closer is active.
let phase = "open";
let waiting = true;
let watcher = true;
let scanning = true;
let owner = "none";
let callerWon = false;
let failed = false;
export function caller() {
  if (owner !== "none") return;
  owner = "caller";
  callerWon = true;
}
export function scanEnds() {
  scanning = false;
}
export function scanFails() {
  if (!scanning) return;
  scanning = false;
  failed = true;
}
export function close() {
  if (phase !== "open") return;
  phase = "waking";
}
export function wake() {
  if (phase !== "waking") return;
  waiting = false;
  phase = "releasing";
}
export function release() {
  if (phase !== "releasing") return;
  watcher = false;
  phase = "removing";
}
export function bellRemoved() {
  if (phase === "removing") phase = "joining";
}
export function bellFails() {
  if (phase !== "removing") return;
  failed = true;
  phase = "joining";
}
export function join() {
  if (phase === "joining" && !scanning) phase = "settling";
}
export function siblingSettles() {
  if (phase === "settling") phase = "last";
}
export function siblingFails() {
  if (phase !== "settling") return;
  failed = true;
  phase = "last";
}
export function refuseRemaining() {
  if (phase !== "last") return;
  if (owner === "none") owner = "closer";
  phase = failed ? "rejected" : "resolved";
}
const ended = () => phase === "resolved" || phase === "rejected";
export const drained = () => !ended() || (!waiting && !watcher && !scanning && owner !== "none");
export const exclusive = () => !callerWon || owner === "caller";
export const visible = () => !failed || phase !== "resolved";
