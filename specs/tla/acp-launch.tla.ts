// One terminal/create attempt, one retry after failure. The parent borrows
// the working directory descriptor only until spawn returns or throws.
let phase = "opening";
let fd = false;
let failed = false;
let retrying = false;
let live = false;
let ids = 0;
let refused = false;
export function openDirectory() {
  if (phase !== "opening") return;
  fd = true;
  phase = "launch";
}
export function spawnError() {
  if (phase !== "launch") return;
  failed = true;
  phase = "cleanup";
}
export function spawned() {
  if (phase !== "launch") return;
  live = true;
  phase = "cleanup";
}
export function releaseDirectory() {
  if (phase !== "cleanup") return;
  fd = false;
  phase = "respond";
}
export function respond() {
  if (phase !== "respond") return;
  if (failed) refused = true;
  else ids += 1;
  phase = "answered";
}
export function retry() {
  if (phase !== "answered" || !refused || retrying) return;
  retrying = true;
  refused = false;
  failed = false;
  phase = "opening";
}
export function reap() {
  if (phase !== "answered" || !live) return;
  live = false;
  phase = "closed";
}
export const released = () => !fd || phase === "launch" || phase === "cleanup";
export const unpublished = () => !failed || (!live && ids === 0);
export const accounted = () =>
  phase !== "answered" || (failed === refused && ids === (live ? 1 : 0));
