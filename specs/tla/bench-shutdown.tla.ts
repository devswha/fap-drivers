// Two inspections share a server but not their results. Group termination succeeds.
let begun = 0;
let inspecting = 0;
let awaitingExit = 0;
let failed = 0;
let reported = 0;
let completed = 0;
let signals = 0;
let server = "running";
let home = true;
export function close() {
  if (begun === 2) return;
  begun += 1;
  inspecting += 1;
}
export function inspectionError() {
  if (inspecting === 0) return;
  inspecting -= 1;
  failed += 1;
  awaitingExit += 1;
}
export function inspected() {
  if (inspecting === 0) return;
  inspecting -= 1;
  awaitingExit += 1;
}
export function shutdown() {
  if (awaitingExit === 0 || server !== "running") return;
  signals += 1;
  server = "stopping";
}
export function reaped() {
  if (server === "stopping") server = "gone";
}
export function finish() {
  if (server !== "gone" || awaitingExit === 0) return;
  home = false;
  awaitingExit -= 1;
  completed += 1;
  if (reported < failed) reported += 1;
}
export const oneSignal = () => signals <= 1;
export const noLeak = () => completed === 0 || (!home && server === "gone");
export const owned = () => begun === inspecting + awaitingExit + completed;
export const errorsSurface = () => completed !== begun || reported === failed;
