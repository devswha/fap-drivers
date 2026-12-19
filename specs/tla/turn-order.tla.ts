// Adjacent queue entries on either side of the first width change. The older
// turn loses its session; the next must restore its header before dispatch.
let older = "queued";
let newer = "queued";
let restored = false;
let replay = "waiting";
let appended = 0;
const before = (left: string, right: string) =>
  left.length === right.length ? left < right : left.length < right.length;
const precedes = () => before("t9999", "t10000");

export function append() {
  if (appended !== 0) return;
  const last = precedes() ? 10000 : 9999;
  appended = last + 1;
}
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
// A poll that failed to arm cannot consume the replay cursor.
export function armFailed() {
  if (older === "lost" && newer === "done" && replay === "waiting") replay = "retry";
}
export function replayFromOlder() {
  if (older !== "lost" || newer !== "done" || replay === "both") return;
  replay = precedes() ? "both" : "olderOnly";
}
export const fifo = () => newer === "queued" || older === "lost";
export const sessionRestored = () => newer === "queued" || restored;
export const inclusiveReplay = () => replay !== "olderOnly";
export const appendAfterImport = () => appended === 0 || appended > 10000;
export const retryable = () => replay !== "retry" || (older === "lost" && newer === "done");
