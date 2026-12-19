// A child can remain silent forever. Once a cut is observed, no handshake
// transition may depend on a frame from that child.
let phase = "new";
let child = false;
let cut = false;
let openedAfterCut = false;

export function launch() {
  if (phase !== "new") return;
  child = true;
  phase = "waiting";
}
export function ready() {
  if (phase === "waiting") phase = "ready";
}
export function open() {
  if (phase !== "ready") return;
  openedAfterCut = cut;
  phase = "opening";
}
export function interrupt() {
  if (cut || phase === "done") return;
  cut = true;
  if (phase === "opening") phase = "stopping";
}
export function reap() {
  if (phase !== "stopping") return;
  child = false;
  phase = "done";
}
export const noSilentWait = () => !cut || phase !== "waiting";
export const noLateOpen = () => !openedAfterCut;
export const noOrphan = () => phase !== "done" || !child;
