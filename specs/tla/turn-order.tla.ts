// Adjacent queue entries on either side of the first width change. The older
// turn loses its session; the next must restore its header before dispatch.
let older = "queued";
let newer = "queued";
let restored = false;
let replay = "waiting";
const precedes = () => "t9999" < "t10000";

export function startOlder() {
  if (older === "queued" && (newer === "done" || precedes())) older = "running";
}
export function loseSession() {
  if (older === "running") older = "lost";
}
export function startNewer() {
  if (newer !== "queued" || older === "running") return;
  if (older === "queued" && precedes()) return;
  restored = older === "lost" && precedes();
  newer = "running";
}
export function finishNewer() {
  if (newer === "running") newer = "done";
}
export function replayFromOlder() {
  if (older !== "lost" || newer !== "done") return;
  replay = precedes() ? "both" : "olderOnly";
}
export const fifo = () => newer === "queued" || older === "lost";
export const sessionRestored = () => newer === "queued" || restored;
export const inclusiveReplay = () => replay !== "olderOnly";
